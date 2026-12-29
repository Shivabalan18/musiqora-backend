import os
import math
import re
import io
import contextlib
import copy
import json
import base64
import asyncio
import random
import time
from datetime import datetime, timedelta, timezone
import urllib.request
import urllib.parse
import urllib.error
import mimetypes
import sqlite3
import hashlib
import secrets
import logging
from collections import OrderedDict

logger = logging.getLogger("musiqora")
from typing import Dict, List, Optional, Any, Tuple
from urllib.parse import unquote
from Cryptodome.Cipher import DES
from concurrent.futures import Future, ThreadPoolExecutor
import difflib
import html

import ytmusicapi
import yt_dlp
import socket
import threading
from zeroconf import IPVersion, ServiceInfo, Zeroconf
from fastapi import BackgroundTasks, Depends, FastAPI, HTTPException, Request, Response, WebSocket, WebSocketDisconnect
from fastapi.middleware.cors import CORSMiddleware
import anyio.to_thread
from starlette.datastructures import MutableHeaders
from fastapi.responses import StreamingResponse, FileResponse, JSONResponse, RedirectResponse, HTMLResponse
from fastapi.staticfiles import StaticFiles
from mutagen.mp3 import MP3
from mutagen.id3 import ID3, APIC

import db

MAX_BODY_BYTES = 10 * 1024 * 1024


@contextlib.asynccontextmanager
async def _lifespan(_app):
    # Most requests wait on the database or a music service in a worker thread.
    # The default of 40 lets a few slow answers hold everyone else up.
    anyio.to_thread.current_default_thread_limiter().total_tokens = 100
    yield
    db.close_pool()


app = FastAPI(title="Musiqora - Premium Player", version="2.0.0", lifespan=_lifespan)


class JsonBody:
    """The request's JSON object, read before the handler so the handler can be a plain function."""

    def __init__(self, raw: bytes):
        self.raw = raw

    def json(self) -> dict:
        data = json.loads(self.raw)
        if not isinstance(data, dict):
            raise ValueError("Expected a JSON object")
        return data


async def read_json_body(request: Request) -> JsonBody:
    """Handlers that use the database or hash passwords must be plain `def` functions, which
    run in worker threads. In an `async def` they freeze every other request while they wait."""
    return JsonBody(await request.body())


_KEY_LOCKS = [threading.Lock() for _ in range(256)]


def key_lock(key: str) -> threading.Lock:
    """One lock per key (some keys share one). Don't take a second one while holding it."""
    return _KEY_LOCKS[hash(key) % len(_KEY_LOCKS)]


class ProtectionMiddleware:
    """Refuses oversized requests and adds security and caching headers."""

    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http":
            return await self.app(scope, receive, send)
        too_big = JSONResponse({"detail": "That's too much data for one request."}, status_code=413)
        length = dict(scope["headers"]).get(b"content-length", b"")
        if length.isdigit() and int(length) > MAX_BODY_BYTES:
            return await too_big(scope, receive, send)
        received = 0

        async def limited_receive():
            nonlocal received
            message = await receive()
            received += len(message.get("body", b""))
            if received > MAX_BODY_BYTES:  # sent without announcing its size
                raise HTTPException(status_code=413, detail="That's too much data for one request.")
            return message

        async def send_with_headers(message):
            if message["type"] == "http.response.start":
                headers = MutableHeaders(scope=message)
                headers.setdefault("X-Content-Type-Options", "nosniff")
                headers.setdefault("X-Frame-Options", "SAMEORIGIN")
                headers.setdefault("Referrer-Policy", "strict-origin-when-cross-origin")
                if os.environ.get("RENDER"):  # always HTTPS there
                    headers.setdefault("Strict-Transport-Security", "max-age=31536000")
                path = scope["path"]
                if message["status"] in (200, 304) and not path.startswith("/api/"):
                    if path.endswith((".js", ".css")) and b"v=" in scope.get("query_string", b""):
                        headers.setdefault("Cache-Control", "public, max-age=604800")
                    elif path.endswith((".png", ".jpg", ".svg", ".webp", ".woff2")):
                        headers.setdefault("Cache-Control", "public, max-age=86400")
                    else:  # pages and the service worker: check for a new version every time
                        headers.setdefault("Cache-Control", "no-cache")
            await send(message)

        await self.app(scope, limited_receive, send_with_headers)


app.add_middleware(ProtectionMiddleware)

# Any origin may call the API (Android WebView, LAN IPs, the hosted site), but
# without credentials: auth uses "Authorization: Bearer" headers, not cookies,
# so other websites cannot ride on a user's session.
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=False,
    allow_methods=["*"],
    allow_headers=["*"],
)


class SelectiveGZipMiddleware:
    """Gzip JSON/HTML responses (search and home data shrink ~5-10x on mobile data),
    but never audio, video downloads or live progress streams: those are already
    compressed or must reach the client chunk by chunk."""

    SKIP_PREFIXES = ("/api/stream/", "/api/yt/stream/", "/api/playlist/import/stream",
                     "/api/playlist/import/text/stream", "/ws/")
    SKIP_SUFFIXES = (".apk", ".mp3", ".m4a", ".mp4", ".webm", ".png", ".jpg", ".jpeg", ".webp")

    def __init__(self, app, minimum_size: int = 1024):
        from starlette.middleware.gzip import GZipMiddleware
        self.app = app
        self.gzip = GZipMiddleware(app, minimum_size=minimum_size)

    async def __call__(self, scope, receive, send):
        path = scope.get("path", "") if scope.get("type") == "http" else ""
        if not path or path.startswith(self.SKIP_PREFIXES) or path.lower().endswith(self.SKIP_SUFFIXES):
            await self.app(scope, receive, send)
        else:
            await self.gzip(scope, receive, send)


app.add_middleware(SelectiveGZipMiddleware, minimum_size=1024)

BASE_DIR = os.path.dirname(os.path.abspath(__file__))


def _load_local_env():
    env_path = os.path.join(BASE_DIR, ".env")
    if not os.path.isfile(env_path):
        return
    try:
        with open(env_path, "r", encoding="utf-8") as fh:
            for line in fh:
                line = line.strip()
                if not line or line.startswith("#") or "=" not in line:
                    continue
                k, v = line.split("=", 1)
                k, v = k.strip(), v.strip().strip('"').strip("'")
                if k and k not in os.environ:
                    os.environ[k] = v
    except Exception:
        pass


_load_local_env()

# Optional crash reporting: set SENTRY_DSN (free plan at sentry.io) to get server errors
# and app crash reports there. Without it, reports only go to the server log.
SENTRY_ENABLED = False
if os.environ.get("SENTRY_DSN"):
    try:
        import sentry_sdk
        sentry_sdk.init(
            dsn=os.environ["SENTRY_DSN"],
            environment=os.environ.get("MUSIQORA_ENV", "production"),
            traces_sample_rate=0.0,   # errors only, no performance tracing
            send_default_pii=False,   # no IPs, cookies or auth headers
        )
        SENTRY_ENABLED = True
    except Exception as e:  # missing package or bad DSN must never stop the server
        logger.warning(f"Sentry not enabled: {e}")

# Where user data (accounts DB, preferences, rooms) is stored. Defaults to the code
# folder, as before. On hosts with a wiped filesystem (e.g. Render without a disk)
# point this at a persistent disk, e.g. MUSIQORA_DATA_DIR=/var/data
DATA_DIR = os.environ.get("MUSIQORA_DATA_DIR") or BASE_DIR
os.makedirs(DATA_DIR, exist_ok=True)
STATIC_DIR = os.path.join(BASE_DIR, "static")
IGNORED_DIRS = {"static", "__pycache__", ".git", ".gemini", "brain", "scratch", "android_project"}

# Memory cache for parsed playlists
PLAYLIST_CACHE: Dict[str, Dict] = {}

class LRUTTLCache:
    """High-performance thread-safe in-memory LRU cache with TTL expiration."""
    def __init__(self, maxsize: int = 1000, default_ttl: int = 3600):
        self.maxsize = maxsize
        self.default_ttl = default_ttl
        self.cache: OrderedDict = OrderedDict()
        self.lock = threading.Lock()
        self.hits = 0
        self.misses = 0

    def get(self, key: str) -> Optional[Any]:
        now = time.time()
        with self.lock:
            if key not in self.cache:
                self.misses += 1
                return None
            val, expire_time = self.cache[key]
            if now > expire_time:
                del self.cache[key]
                self.misses += 1
                return None
            self.cache.move_to_end(key)
            self.hits += 1
            return val

    def set(self, key: str, value: Any, ttl: Optional[int] = None):
        if value is None:
            return
        expire_time = time.time() + (ttl if ttl is not None else self.default_ttl)
        with self.lock:
            if key in self.cache:
                self.cache.move_to_end(key)
            self.cache[key] = (value, expire_time)
            if len(self.cache) > self.maxsize:
                self.cache.popitem(last=False)

    def stats(self) -> Dict[str, Any]:
        with self.lock:
            total = self.hits + self.misses
            hit_ratio = round((self.hits / total * 100), 1) if total > 0 else 0.0
            return {
                "size": len(self.cache),
                "maxsize": self.maxsize,
                "hits": self.hits,
                "misses": self.misses,
                "hit_ratio_percent": hit_ratio
            }

    def clear(self):
        with self.lock:
            self.cache.clear()

SEARCH_LRU_CACHE = LRUTTLCache(maxsize=1500, default_ttl=7200) # 2 hours TTL for search queries
RECO_LRU_CACHE = LRUTTLCache(maxsize=600, default_ttl=3600)    # 1 hour TTL for recommendation mixes
COVER_RESOLVE_CACHE = LRUTTLCache(maxsize=4000, default_ttl=86400 * 7) # 7 days TTL for cover images

def format_duration(seconds: float) -> str:
    total_sec = int(round(seconds))
    h = total_sec // 3600
    m = (total_sec % 3600) // 60
    s = total_sec % 60
    if h > 0:
        return f"{h}:{m:02d}:{s:02d}"
    return f"{m}:{s:02d}"

def scan_library():
    """Scans all folders and parses metadata into memory cache."""
    global PLAYLIST_CACHE
    new_cache = {}
    
    entries = sorted(os.listdir(BASE_DIR))
    for entry in entries:
        full_path = os.path.join(BASE_DIR, entry)
        if not os.path.isdir(full_path) or entry.startswith('.') or entry in IGNORED_DIRS:
            continue
            
        mp3_files = [f for f in sorted(os.listdir(full_path)) if f.lower().endswith('.mp3')]
        if not mp3_files:
            continue
            
        playlist_name = entry
        songs = []
        total_duration = 0.0
        
        for idx, filename in enumerate(mp3_files, 1):
            file_path = os.path.join(full_path, filename)
            title = os.path.splitext(filename)[0]
            artist = "Unknown Artist"
            album = playlist_name
            duration_sec = 0.0
            has_cover = False
            
            try:
                audio = MP3(file_path)
                duration_sec = float(audio.info.length)
                total_duration += duration_sec
                
                # Check ID3 tags
                if audio.tags:
                    if 'TIT2' in audio.tags and str(audio.tags['TIT2']).strip():
                        title = str(audio.tags['TIT2']).strip()
                    if 'TPE1' in audio.tags and str(audio.tags['TPE1']).strip():
                        artist = str(audio.tags['TPE1']).strip()
                    if 'TALB' in audio.tags and str(audio.tags['TALB']).strip():
                        album = str(audio.tags['TALB']).strip()
                        
                    for tag in audio.tags.values():
                        if isinstance(tag, APIC):
                            has_cover = True
                            break
            except Exception as e:
                # Fallback to filename parsing
                if " - " in title:
                    parts = title.split(" - ", 1)
                    title, artist = parts[0].strip(), parts[1].strip()
                    
            songs.append({
                "id": f"{playlist_name}_{idx}",
                "index": idx,
                "filename": filename,
                "title": title,
                "artist": artist,
                "album": album,
                "duration": format_duration(duration_sec),
                "duration_seconds": round(duration_sec, 2),
                "has_cover": has_cover,
                "cover_url": f"/api/cover/{playlist_name}/{filename}",
                "stream_url": f"/api/stream/{playlist_name}/{filename}"
            })
            
        new_cache[playlist_name] = {
            "name": playlist_name,
            "track_count": len(songs),
            "total_duration": format_duration(total_duration),
            "cover_url": f"/api/playlist-cover/{playlist_name}",
            "songs": songs
        }
        
    PLAYLIST_CACHE = new_cache
    print(f"Library scanned: Found {len(PLAYLIST_CACHE)} playlists with {sum(p['track_count'] for p in PLAYLIST_CACHE.values())} total songs.")

# Initial scan
scan_library()

@app.get("/api/playlists")
def get_playlists():
    """Returns list of playlists with metadata."""
    if not PLAYLIST_CACHE:
        scan_library()
    summary = []
    for p in PLAYLIST_CACHE.values():
        summary.append({
            "name": p["name"],
            "track_count": p["track_count"],
            "total_duration": p["total_duration"],
            "cover_url": p["cover_url"]
        })
    return summary

@app.get("/api/playlists/{playlist_name}")
def get_playlist_details(playlist_name: str):
    """Returns detailed track list for a specific playlist."""
    playlist_name = unquote(playlist_name)
    if playlist_name not in PLAYLIST_CACHE:
        scan_library()
    if playlist_name not in PLAYLIST_CACHE:
        raise HTTPException(status_code=404, detail="Playlist not found")
    return PLAYLIST_CACHE[playlist_name]

@app.get("/api/playlist-cover/{playlist_name}")
def get_playlist_cover(playlist_name: str):
    """Returns the cover of the first track with artwork in the playlist."""
    playlist_name = unquote(playlist_name)
    if playlist_name not in PLAYLIST_CACHE:
        scan_library()
    playlist = PLAYLIST_CACHE.get(playlist_name)
    if not playlist:
        raise HTTPException(status_code=404, detail="Playlist not found")
        
    for song in playlist["songs"]:
        file_path = os.path.join(BASE_DIR, playlist_name, song["filename"])
        try:
            audio = MP3(file_path)
            if audio.tags:
                for tag in audio.tags.values():
                    if isinstance(tag, APIC):
                        return Response(
                            content=tag.data,
                            media_type=tag.mime,
                            headers={"Cache-Control": "public, max-age=86400"}
                        )
        except Exception:
            continue
            
    # Fallback default Musiqora SVG cover
    svg = f'''<svg xmlns="http://www.w3.org/2000/svg" width="600" height="600" viewBox="0 0 600 600">
      <defs>
        <linearGradient id="grad" x1="0%" y1="0%" x2="100%" y2="100%">
          <stop offset="0%" stop-color="#1e242c" />
          <stop offset="100%" stop-color="#0c0e12" />
        </linearGradient>
        <linearGradient id="gold" x1="0%" y1="0%" x2="100%" y2="100%">
          <stop offset="0%" stop-color="#f5d77f" />
          <stop offset="100%" stop-color="#b8860b" />
        </linearGradient>
      </defs>
      <rect width="600" height="600" fill="url(#grad)" />
      <image x="150" y="80" width="300" height="300" href="/icon.png" />
      <text x="300" y="470" font-family="-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif" font-size="34" font-weight="bold" fill="#ffffff" text-anchor="middle">{html.escape(playlist_name)}</text>
      <text x="300" y="515" font-family="-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif" font-size="18" font-weight="700" letter-spacing="3" fill="url(#gold)" text-anchor="middle">MUSIQORA</text>
    </svg>'''
    return Response(content=svg, media_type="image/svg+xml")

def safe_resolve_path(playlist_name: str, filename: str) -> str:
    """Path of an MP3 inside a playlist folder; anything else is "not found".

    The code, the settings file and the user database live next to the playlist folders,
    so both names must be plain names and only .mp3 files are ever served."""
    playlist_name = unquote(playlist_name).strip()
    filename = unquote(filename).strip()
    base_real = os.path.realpath(BASE_DIR)
    for name in (playlist_name, filename):
        if not name or name.startswith(".") or any(ch in name for ch in ("/", "\\", "\0")):
            raise HTTPException(status_code=404, detail="File not found")
    target_path = os.path.realpath(os.path.join(base_real, playlist_name, filename))
    if (
        not target_path.lower().endswith(".mp3")
        or not target_path.startswith(base_real + os.sep)
        or not os.path.isfile(target_path)
    ):
        raise HTTPException(status_code=404, detail="File not found")
    return target_path

@app.api_route("/api/cover/{playlist_name}/{filename}", methods=["GET", "HEAD"])
def get_song_cover(playlist_name: str, filename: str):
    """Extracts and streams embedded album artwork for an MP3 file, or resolves online artwork."""
    audio = None
    try:
        file_path = safe_resolve_path(playlist_name, filename)
        audio = MP3(file_path)
        if audio and audio.tags:
            for tag in audio.tags.values():
                if isinstance(tag, APIC):
                    return Response(
                        content=tag.data,
                        media_type=tag.mime,
                        headers={"Cache-Control": "public, max-age=86400"}
                    )
    except Exception:
        pass
        
    # If no embedded ID3 APIC artwork, dynamically resolve relevant cover by title & artist
    title = ""
    artist = ""
    try:
        if audio and audio.tags:
            title = str(audio.tags.get("TIT2", "")).strip()
            artist = str(audio.tags.get("TPE1", "")).strip()
    except Exception:
        pass
    if not title:
        raw_name = os.path.splitext(filename)[0]
        if " - " in raw_name:
            parts = raw_name.split(" - ", 1)
            artist = artist or parts[0].strip()
            title = parts[1].strip()
        else:
            title = raw_name.strip()
            
    if title:
        q = urllib.parse.urlencode({"title": title, "artist": artist, "album": playlist_name})
        return RedirectResponse(url=f"/api/cover/resolve?{q}", status_code=307)
        
    return get_playlist_cover(playlist_name)

@app.get("/api/stream/{playlist_name}/{filename}")
async def stream_song(playlist_name: str, filename: str, request: Request):
    """HTTP Range Request stream handler for smooth seeking and buffering."""
    file_path = safe_resolve_path(playlist_name, filename)
    file_size = os.path.getsize(file_path)
    range_header = request.headers.get("range")
    
    if range_header:
        # e.g. "bytes=0-1024" or "bytes=1024-"
        range_match = re.match(r"bytes=(\d+)-(\d*)", range_header)
        if range_match:
            start = int(range_match.group(1))
            end = int(range_match.group(2)) if range_match.group(2) else file_size - 1
            if end >= file_size:
                end = file_size - 1
            if start > end:  # past the end of the file
                return Response(status_code=416, headers={"Content-Range": f"bytes */{file_size}"})
            chunk_length = (end - start) + 1
            
            def iterfile():
                with open(file_path, "rb") as f:
                    f.seek(start)
                    bytes_remaining = chunk_length
                    chunk_size = 64 * 1024
                    while bytes_remaining > 0:
                        read_size = min(chunk_size, bytes_remaining)
                        data = f.read(read_size)
                        if not data:
                            break
                        bytes_remaining -= len(data)
                        yield data
                        
            headers = {
                "Content-Range": f"bytes {start}-{end}/{file_size}",
                "Accept-Ranges": "bytes",
                "Content-Length": str(chunk_length),
                "Content-Type": "audio/mpeg",
                "Cache-Control": "no-cache",
            }
            return StreamingResponse(iterfile(), status_code=206, headers=headers)
            
    # Default full file stream
    def iterfile_full():
        with open(file_path, "rb") as f:
            while chunk := f.read(64 * 1024):
                yield chunk
                
    headers = {
        "Accept-Ranges": "bytes",
        "Content-Length": str(file_size),
        "Content-Type": "audio/mpeg",
        "Cache-Control": "no-cache",
    }
    return StreamingResponse(iterfile_full(), status_code=200, headers=headers)

@app.get("/api/search")
def search_library(q: str = "", lang: str = "", pref_lang: str = "tamil"):
    """Global search across all playlists and all local songs with rich metadata and offline badge support."""
    query = q.lower().strip()
    if not query:
        return {"top_result": None, "songs": [], "count": 0, "is_offline": True}
    target_lang = (lang or "").lower().strip()
    preferred_lang = (pref_lang or "tamil").split(",")[0].lower().strip()
    query_lang = _explicit_search_language(query)
    if target_lang == "all" and not query_lang:
        effective_lang = "all"  # the "All" chip: every song in your library
    else:
        effective_lang = _canonical_language(
            target_lang if target_lang and target_lang != "all" else query_lang or preferred_lang
        )
    matches = []
    seen_ids = set()
    for playlist_name, pl in PLAYLIST_CACHE.items():
        for song in pl.get("songs", []):
            sid = song.get("id")
            if sid and sid in seen_ids:
                continue
            t = song.get("title", "").lower()
            a = song.get("artist", "").lower()
            alb = song.get("album", "").lower()
            if query in t or query in a or query in alb or query in playlist_name.lower():
                seen_ids.add(sid)
                matches.append({
                    **song,
                    "playlist_name": playlist_name,
                    "source": "local",
                    "badge": "Offline • Local",
                    "is_offline": True,
                    "has_320kbps": True
                })
    if effective_lang != "all":
        matching_songs = []
        for song in matches:
            if _song_matches_language(song, effective_lang):
                if not song.get("language"):
                    song["language"] = detect_song_language(
                        title=song.get("title", ""),
                        album=song.get("album", ""),
                        playlist_name=song.get("playlist_name", ""),
                    )
                matching_songs.append(song)
        matches = matching_songs

    def local_song_score(s):
        t = s.get("title", "").lower().strip()
        a = s.get("artist", "").lower().strip()
        if t == query: return 0
        if t.startswith(query): return 1
        if any(w.startswith(query) for w in t.split()): return 2
        if query in t: return 3
        if a == query: return 10
        if a.startswith(query): return 11
        if any(w.startswith(query) for w in a.split()): return 12
        if query in a: return 13
        return 20
    matches.sort(key=local_song_score)
    if not matches:
        try:
            online_res = online_search_all(
                q=query,
                n=20,
                lang=target_lang,
                pref_lang=preferred_lang,
            )
            if online_res and online_res.get("songs"):
                return {
                    "top_result": online_res.get("top_result"),
                    "songs": online_res.get("songs", []),
                    "count": len(online_res.get("songs", [])),
                    "is_offline": False
                }
        except Exception as e:
            print("Online search fallback error in /api/search:", e)
    top_song = matches[0] if matches else None
    top_result = None
    if top_song:
        top_result = {
            "type": "song",
            "is_movie": False,
            "id": top_song.get("id"),
            "title": top_song.get("title"),
            "subtitle": f"Offline Song • {top_song.get('artist', 'Local')}",
            "cover_url": top_song.get("cover_url", ""),
            "extra": "Offline • Local",
            "song": top_song
        }
    return {
        "top_result": top_result,
        "songs": matches,
        "count": len(matches),
        "is_offline": True
    }

# ================= ONLINE MUSIC ENGINE (JIOSAAVN & LRCLIB) =================

def clean_html(s: str) -> str:
    if not s:
        return ""
    return s.replace("&quot;", '"').replace("&#039;", "'").replace("&amp;", "&").replace("&lt;", "<").replace("&gt;", ">").strip()

def fix_cover_url(url: str) -> str:
    if not url:
        return ""
    url = str(url).strip()
    if url.startswith("http://"):
        url = "https://" + url[7:]
    
    # JioSaavn / Saavn CDN upgrades (150x150, 50x50, webp to crisp 500x500 JPG)
    if "saavncdn.com" in url or "jiosaavn" in url:
        url = url.replace("150x150", "500x500").replace("50x50", "500x500").replace(".webp", ".jpg")
    
    # YouTube Music / Google User Content thumbnails (upgrade w60/w120 to crisp 1200x1200 HD)
    elif "googleusercontent.com" in url or "ggpht.com" in url:
        if re.search(r"=w\d+-h\d+", url):
            url = re.sub(r"=w\d+-h\d+.*", "=w1200-h1200-l95-rj", url)
        elif re.search(r"=s\d+", url):
            url = re.sub(r"=s\d+.*", "=s1200-c-k-c0x00ffffff-no-rj", url)
        elif "=" in url:
            base = url.split("=")[0]
            url = base + "=w1200-h1200-l95-rj"
        else:
            url += "=w1200-h1200-l95-rj"

    # Spotify album art (upgrade 64x64 / 300x300 to 640x640 HD)
    elif "scdn.co" in url or "spotifycdn.com" in url:
        url = url.replace("ab67616d00001e02", "ab67616d0000b273").replace("ab67616d00004851", "ab67616d0000b273")

    # Apple iTunes artwork (upgrade to 1200x1200 HD)
    elif "mzstatic.com" in url:
        url = re.sub(r"\d+x\d+bb", "1200x1200bb", url)
            
    elif "ytimg.com" in url:
        url = url.replace("/default.jpg", "/hqdefault.jpg").replace("/mqdefault.jpg", "/hqdefault.jpg")
        
    elif "last.fm" in url or "lastfm" in url:
        url = url.replace("/34s/", "/500x500/").replace("/64s/", "/500x500/").replace("/174s/", "/500x500/").replace("/300x300/", "/500x500/")

    return url

def decrypt_saavn_url(enc: str) -> str:
    if not enc:
        return ""
    try:
        cipher = DES.new(b"38346591", DES.MODE_ECB)
        dec = cipher.decrypt(base64.b64decode(enc.strip()))
        pad = dec[-1]
        url = dec[:-pad].decode("utf-8")
        return url.replace("_96.mp4", "_320.mp4").replace("_160.mp4", "_320.mp4")
    except Exception:
        return ""

def _safe_int(value) -> Optional[int]:
    try:
        return int(str(value).strip())
    except (TypeError, ValueError):
        return None

def format_saavn_song(item: dict) -> dict:
    more = item.get("more_info", {})
    enc = more.get("encrypted_media_url", "") or item.get("encrypted_media_url", "")
    stream_url = decrypt_saavn_url(enc)
    
    artist_map = more.get("artistMap", {})
    primary = artist_map.get("primary_artists", [])
    singers = artist_map.get("singers", [])
    featured = artist_map.get("featured_artists", [])
    all_artists = artist_map.get("artists", [])
    
    artist_names = []
    # Collect vocalists and singers first so actual singers are credited
    for s in singers:
        n = clean_html(s.get("name", "")).strip()
        if n and n not in artist_names:
            artist_names.append(n)
    for p in primary:
        n = clean_html(p.get("name", "")).strip()
        if n and n not in artist_names:
            artist_names.append(n)
    for f in featured:
        n = clean_html(f.get("name", "")).strip()
        if n and n not in artist_names:
            artist_names.append(n)
    for a in all_artists:
        if a.get("role") in ("singer", "primary_artists"):
            n = clean_html(a.get("name", "")).strip()
            if n and n not in artist_names:
                artist_names.append(n)
                
    if artist_names:
        artist_name = ", ".join(artist_names)
    else:
        artist_name = clean_html(item.get("singers") or item.get("primary_artists") or item.get("subtitle", "") or more.get("music", "") or "Unknown Artist")
        
    raw_title = clean_html(item.get("title") or item.get("song") or "Unknown Title")
    t_lower = raw_title.lower().strip()
    
    # Specific handling for Rathinamo & Male/Female version clarity
    if "rathinamo" in t_lower:
        if "female" in t_lower:
            raw_title = "Rathinamo (Female Version)"
            artist_name = "Tanisha Gnanavel, Saurav Srisan"
        elif "telugu" in t_lower:
            raw_title = "Rathinamo (Telugu)"
            artist_name = "RCP Pachaiyappan, Saurav Srisan"
        elif "yaarukkum" in t_lower:
            raw_title = "Rathinamo X Yaarukkum Sollaama"
            artist_name = "DJ Sergio, Saurav Srisan, Tanisha Gnanavel"
        else:
            raw_title = "Rathinamo (Male Version)"
            artist_name = "Saurav Srisan"
        
    duration = 0
    try:
        duration = int(more.get("duration", 0) or item.get("duration", 0))
    except Exception:
        pass
    m = duration // 60
    s = duration % 60
    dur_str = f"{m}:{s:02d}"
    
    song_id = item.get("id") or str(abs(hash(raw_title)))
    
    # Acoustic mood and energy classification for DJ-style smooth transitions
    comb_text = f"{raw_title} {artist_name} {more.get('album', '')}".lower()
    high_kws = ["dance", "remix", "beat", "party", "kuthu", "mass", "fast", "anthem", "rock", "club", "edm", "electro", "dj", "drill"]
    mellow_kws = ["melody", "acoustic", "sad", "soul", "unplugged", "chill", "lofi", "piano", "flute", "sleep", "night", "soft", "breeze"]
    if any(k in comb_text for k in high_kws):
        energy_class = "high"
        vibe_tag = "⚡ High Energy"
    elif any(k in comb_text for k in mellow_kws):
        energy_class = "mellow"
        vibe_tag = "🌙 Mellow Acoustic"
    else:
        energy_class = "medium"
        vibe_tag = "🎵 Groove Pop"

    return {
        "id": "saavn_" + str(song_id),
        "raw_id": str(song_id),
        "title": raw_title,
        "artist": clean_html(artist_name),
        "album": clean_html(more.get("album", "") or item.get("album", "")),
        "album_id": str(more.get("album_id") or item.get("album_id") or "").strip(),
        "duration": dur_str,
        "duration_seconds": duration,
        "cover_url": fix_cover_url(item.get("image", "")) or f"/api/cover/resolve?title={urllib.parse.quote(clean_html(raw_title))}&artist={urllib.parse.quote(clean_html(artist_name))}",
        "stream_url": stream_url,
        "year": item.get("year", ""),
        "has_lyrics": more.get("has_lyrics") == "true",
        "has_320kbps": more.get("320kbps") == "true",
        "language": clean_html(item.get("language") or more.get("language") or "").lower().strip(),
        "play_count": _safe_int(item.get("play_count")),
        "source": "jiosaavn",
        "badge": "Studio 320k",
        "energy_class": energy_class,
        "vibe_tag": vibe_tag
    }

def fetch_json_safe(url: str, timeout: int = 7, retries: int = 2):
    last_err = None
    for attempt in range(retries + 1):
        try:
            req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64)"})
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                return json.loads(resp.read().decode("utf-8"))
        except Exception as e:
            last_err = e
            if attempt < retries:
                time.sleep(0.25 * (attempt + 1))
    print(f"fetch_json_safe error for {url}:", last_err)
    return None

# ================= YOUTUBE MUSIC UNIVERSAL ENGINE =================

YOUTUBE_STREAM_CACHE: Dict[str, Dict] = {}
yt_client = None

def get_yt_client():
    global yt_client
    if yt_client is None:
        try:
            yt_client = ytmusicapi.YTMusic()
        except Exception as e:
            print("ytmusicapi init error:", e)
    return yt_client

def get_youtube_audio_url(video_id: str, force_refresh: bool = False) -> Optional[str]:
    """Extracts or retrieves cached high-bitrate audio stream URL for a YouTube track with bot-bypass headers."""
    now = time.time()
    if not force_refresh and video_id in YOUTUBE_STREAM_CACHE:
        item = YOUTUBE_STREAM_CACHE[video_id]
        if now < item["expires"]:
            return item["url"]
            
    base_opts = {
        'format': 'bestaudio[ext=m4a]/bestaudio[ext=webm]/bestaudio/best',
        'quiet': True,
        'no_warnings': True,
        'skip_download': True,
        'socket_timeout': 10,
        'retries': 3,
    }
    attempts = [
        dict(base_opts),
        {**base_opts, 'extractor_args': {'youtube': {'player_client': ['android', 'ios', 'web']}}},
    ]
    for ydl_opts in attempts:
        try:
            with yt_dlp.YoutubeDL(ydl_opts) as ydl:
                info = ydl.extract_info(f'https://www.youtube.com/watch?v={video_id}', download=False)
                url = info.get('url')
                if url:
                    exp_match = re.search(r'expire=(\d+)', url)
                    expires_at = (int(exp_match.group(1)) - 180) if exp_match else (now + 10800)
                    YOUTUBE_STREAM_CACHE[video_id] = {
                        "url": url,
                        "expires": max(now + 60, expires_at),
                        "duration": info.get("duration", 0)
                    }
                    return url
        except Exception as e:
            logger.warning(f"yt_dlp extraction error for {video_id}: {e}")
    return None

def search_itunes(query: str, limit: int = 3) -> List[Dict]:
    """Official Apple iTunes Search API fallback: High-reliability preview streams with no API keys or rate throttling."""
    try:
        url = f"https://itunes.apple.com/search?term={urllib.parse.quote(query)}&entity=song&limit={limit}"
        req = urllib.request.Request(url, headers={"User-Agent": "Musiqora/2.0"})
        with urllib.request.urlopen(req, timeout=5) as resp:
            data = json.loads(resp.read().decode("utf-8"))
            results = []
            for item in data.get("results", []):
                p_url = item.get("previewUrl")
                if p_url:
                    results.append({
                        "id": f"itunes_{item.get('trackId')}",
                        "title": item.get("trackName", ""),
                        "artist": item.get("artistName", ""),
                        "album": item.get("collectionName", ""),
                        "duration": format_duration(int(item.get("trackTimeMillis", 0) / 1000)),
                        "duration_seconds": int(item.get("trackTimeMillis", 0) / 1000),
                        "stream_url": p_url,
                        "cover_url": (item.get("artworkUrl100", "")).replace("100x100bb", "600x600bb"),
                        "badge": "Studio HQ",
                        "source": "itunes"
                    })
            return results
    except Exception as e:
        logger.warning(f"iTunes fallback search notice: {e}")
        return []

def search_youtube_music(query: str, limit: int = 15) -> List[Dict]:
    """Searches YouTube Music for tracks, remixes, covers, and indie songs."""
    client = get_yt_client()
    if not client:
        return []
    try:
        raw = client.search(query, filter="songs") or []
        formatted = []
        for item in raw[:limit]:
            video_id = item.get("videoId")
            if not video_id:
                continue
            artists = item.get("artists", [])
            artist_str = ", ".join([a.get("name", "") for a in artists if a.get("name")]) or "Artist"
            album_name = item.get("album", {}).get("name", "") if isinstance(item.get("album"), dict) else ""
            thumbnails = item.get("thumbnails", [])
            raw_cover = thumbnails[-1]["url"] if thumbnails else ""
            cover_url = fix_cover_url(raw_cover) if raw_cover else ""
            if not cover_url or "icon.png" in cover_url:
                clean_t = clean_html(item.get("title", "Unknown Title"))
                cover_url = f"/api/cover/resolve?title={urllib.parse.quote(clean_t)}&artist={urllib.parse.quote(clean_html(artist_str))}"
            duration_sec = 0
            dur_str = item.get("duration", "3:30")
            if ":" in dur_str:
                parts = dur_str.split(":")
                try:
                    if len(parts) == 2:
                        duration_sec = int(parts[0]) * 60 + int(parts[1])
                    elif len(parts) == 3:
                        duration_sec = int(parts[0]) * 3600 + int(parts[1]) * 60 + int(parts[2])
                except Exception:
                    pass
            formatted.append({
                "id": f"yt_{video_id}",
                "raw_id": video_id,
                "title": clean_html(item.get("title", "Unknown Title")),
                "artist": clean_html(artist_str),
                "album": clean_html(album_name),
                "duration": dur_str,
                "duration_seconds": duration_sec,
                "cover_url": cover_url,
                "stream_url": f"/api/yt/stream/{video_id}",
                "source": "youtube",
                "badge": "YouTube HQ",
                "has_320kbps": False,
                "has_lyrics": True
            })
        return formatted
    except Exception as e:
        print("YouTube Music search error:", e)
        return []

def generate_dynamic_song_cover_svg(title: str, artist: str = "", album: str = "") -> str:
    """Generates an aesthetic studio vinyl album cover SVG tailored to the song metadata."""
    seed = f"{title.lower().strip()}_{artist.lower().strip()}"
    h = int(hashlib.md5(seed.encode("utf-8")).hexdigest()[:8], 16) if seed.strip("_") else 42
    
    palettes = [
        ("#6366f1", "#a855f7", "#38bdf8"), # Indigo / Purple / Sky
        ("#ec4899", "#f43f5e", "#fbbf24"), # Pink / Rose / Amber
        ("#10b981", "#06b6d4", "#6ee7b7"), # Emerald / Cyan / Mint
        ("#f59e0b", "#ef4444", "#fde047"), # Amber / Red / Yellow
        ("#8b5cf6", "#3b82f6", "#c084fc"), # Violet / Blue / Lilac
        ("#14b8a6", "#0284c7", "#5eead4"), # Teal / Ocean / Aqua
        ("#f97316", "#db2777", "#fbcfe8"), # Sunset Orange / Pink
        ("#0ea5e9", "#6366f1", "#93c5fd"), # Sky / Indigo / Ice
    ]
    p = palettes[h % len(palettes)]
    c1, c2, accent = p[0], p[1], p[2]
    
    safe_title = html.escape((title or "Unknown Track")[:32])
    safe_artist = html.escape((artist or album or "Musiqora Hi-Fi")[:36])
    raw_in = (title[:2] if title and title.strip() else "MQ").upper()
    initials = html.escape(raw_in)
    
    return f'''<svg xmlns="http://www.w3.org/2000/svg" width="600" height="600" viewBox="0 0 600 600">
  <defs>
    <radialGradient id="bgGrad" cx="50%" cy="30%" r="80%">
      <stop offset="0%" stop-color="#181a20" />
      <stop offset="100%" stop-color="#0a0b0e" />
    </radialGradient>
    <linearGradient id="artGrad" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" stop-color="{c1}" />
      <stop offset="100%" stop-color="{c2}" />
    </linearGradient>
    <linearGradient id="vinylShine" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" stop-color="rgba(255,255,255,0.08)" />
      <stop offset="50%" stop-color="rgba(255,255,255,0.01)" />
      <stop offset="100%" stop-color="rgba(255,255,255,0.08)" />
    </linearGradient>
    <filter id="glow" x="-20%" y="-20%" width="140%" height="140%">
      <feGaussianBlur stdDeviation="24" result="blur" />
      <feComposite in="SourceGraphic" in2="blur" operator="over" />
    </filter>
  </defs>

  <rect width="600" height="600" fill="url(#bgGrad)" />
  <circle cx="300" cy="240" r="180" fill="{c1}" opacity="0.22" filter="url(#glow)" />
  <circle cx="360" cy="280" r="140" fill="{c2}" opacity="0.18" filter="url(#glow)" />

  <circle cx="300" cy="240" r="190" fill="#121418" stroke="#262930" stroke-width="4" />
  <circle cx="300" cy="240" r="172" fill="none" stroke="#1c1e24" stroke-width="1.5" />
  <circle cx="300" cy="240" r="154" fill="none" stroke="#1f2229" stroke-width="1.5" />
  <circle cx="300" cy="240" r="136" fill="none" stroke="#1c1e24" stroke-width="1.5" />
  <circle cx="300" cy="240" r="118" fill="none" stroke="#242730" stroke-width="1.5" />
  <circle cx="300" cy="240" r="190" fill="url(#vinylShine)" />

  <circle cx="300" cy="240" r="92" fill="url(#artGrad)" stroke="#ffffff" stroke-opacity="0.15" stroke-width="3" />
  <text x="300" y="230" font-family="system-ui, -apple-system, sans-serif" font-size="42" font-weight="900" fill="#ffffff" text-anchor="middle" letter-spacing="2">{initials}</text>
  
  <g fill="#ffffff" opacity="0.85" transform="translate(255, 248)">
    <rect x="0" y="10" width="6" height="14" rx="3" />
    <rect x="12" y="4" width="6" height="20" rx="3" />
    <rect x="24" y="0" width="6" height="24" rx="3" />
    <rect x="36" y="8" width="6" height="16" rx="3" />
    <rect x="48" y="2" width="6" height="22" rx="3" />
    <rect x="60" y="6" width="6" height="18" rx="3" />
    <rect x="72" y="12" width="6" height="12" rx="3" />
    <rect x="84" y="5" width="6" height="19" rx="3" />
  </g>

  <circle cx="300" cy="240" r="15" fill="#0a0b0e" stroke="{accent}" stroke-width="2.5" />

  <rect x="40" y="456" width="520" height="108" rx="16" fill="rgba(25, 28, 36, 0.75)" stroke="rgba(255,255,255,0.08)" stroke-width="1" />
  <text x="64" y="496" font-family="system-ui, -apple-system, sans-serif" font-size="24" font-weight="800" fill="#ffffff">{safe_title}</text>
  <text x="64" y="528" font-family="system-ui, -apple-system, sans-serif" font-size="16" font-weight="500" fill="rgba(255,255,255,0.65)">{safe_artist}</text>
  
  <rect x="452" y="482" width="92" height="24" rx="12" fill="{accent}" fill-opacity="0.18" stroke="{accent}" stroke-width="1" />
  <text x="498" y="498" font-family="system-ui, -apple-system, sans-serif" font-size="10" font-weight="700" fill="{accent}" text-anchor="middle" letter-spacing="1">STUDIO</text>
</svg>'''

def resolve_cover_image(title: str, artist: str = "", album: str = "") -> Tuple[str, bool]:
    """Resolves cover image URL using JioSaavn, YouTube Music, or generates dynamic SVG."""
    clean_t = clean_html(title or "").strip()
    clean_a = clean_html(artist or "").strip()
    clean_alb = clean_html(album or "").strip()
    
    clean_t = re.sub(r'\(From\s+[\"\'][^\"\']+[\"\']\)', '', clean_t, flags=re.I)
    clean_t = re.sub(r'\(Official\s*(Music\s*)?(Video|Audio|Lyric\s*Video)?\)', '', clean_t, flags=re.I)
    clean_t = re.sub(r'\[(Official\s*)?(Music\s*)?(Video|Audio|Lyric\s*Video|HD|4K|HQ)?\]', '', clean_t, flags=re.I)
    clean_t = re.sub(r'\(Lyric\s*Video\)', '', clean_t, flags=re.I)
    clean_t = re.sub(r'-\s*Remaster(ed)?(\s*\d+)?', '', clean_t, flags=re.I)
    clean_t = re.sub(r'\(Original Motion Picture Soundtrack\)', '', clean_t, flags=re.I)
    clean_t = re.sub(r'\|\s*.*$', '', clean_t).strip()

    cache_key = f"{clean_t.lower()}|{clean_a.lower()}|{clean_alb.lower()}"
    cached = COVER_RESOLVE_CACHE.get(cache_key)
    if cached:
        if cached.startswith("<svg"):
            return (cached, True)
        return (cached, False)

    search_query = f"{clean_t} {clean_a}".strip()
    if not search_query and clean_alb:
        search_query = clean_alb

    if search_query:
        # 1. JioSaavn Search (fastest, official high-res studio covers)
        try:
            q_enc = urllib.parse.quote(search_query)
            saavn_url = f"https://www.jiosaavn.com/api.php?__call=search.getResults&_format=json&_marker=0&api_version=4&ctx=web6dot0&q={q_enc}&n=3&p=1"
            req = urllib.request.Request(saavn_url, headers={"User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64)"})
            with urllib.request.urlopen(req, timeout=3.5) as resp:
                data = json.loads(resp.read().decode("utf-8"))
                results = data.get("results", [])
                for r in results:
                    img = r.get("image", "")
                    if img:
                        upgraded = fix_cover_url(img)
                        if upgraded.startswith("http"):
                            COVER_RESOLVE_CACHE.set(cache_key, upgraded)
                            return (upgraded, False)
        except Exception:
            pass

        # 2. YouTube Music Search (comprehensive indie and international catalog)
        try:
            yt = get_yt_client()
            if yt:
                res = yt.search(search_query, filter="songs") or []
                for item in res[:3]:
                    thumbs = item.get("thumbnails", [])
                    if thumbs:
                        upgraded = fix_cover_url(thumbs[-1]["url"])
                        if upgraded.startswith("http"):
                            COVER_RESOLVE_CACHE.set(cache_key, upgraded)
                            return (upgraded, False)
        except Exception:
            pass

    # 3. Dynamic Vinyl Artwork Fallback
    svg = generate_dynamic_song_cover_svg(title or clean_t, artist or clean_a, album or clean_alb)
    COVER_RESOLVE_CACHE.set(cache_key, svg)
    return (svg, True)

@app.api_route("/api/cover/resolve", methods=["GET", "HEAD"])
def api_resolve_song_cover(title: str = "", artist: str = "", album: str = ""):
    """Resolves and returns or redirects to the most relevant high-res album artwork for any song."""
    val, is_svg = resolve_cover_image(title, artist, album)
    if is_svg:
        return Response(content=val, media_type="image/svg+xml", headers={"Cache-Control": "public, max-age=86400"})
    return RedirectResponse(url=val, status_code=307, headers={"Cache-Control": "public, max-age=604800"})

@app.get("/api/yt/search")
def api_yt_search(q: str = "", n: int = 20):
    """Direct search on YouTube Music catalog."""
    if not q.strip():
        return []
    return search_youtube_music(q.strip(), limit=n)

@app.api_route("/api/yt/stream/{video_id}", methods=["GET", "HEAD"])
def stream_youtube_song(video_id: str, request: Request):
    """Streams audio extracted from YouTube Music with HTTP Range Request support for seek/offline caching."""
    stream_url = get_youtube_audio_url(video_id)
    if not stream_url:
        raise HTTPException(status_code=404, detail="Audio stream not found")
        
    if request.method == "HEAD":
        return Response(status_code=200, headers={"Accept-Ranges": "bytes", "Content-Type": "audio/mp4"})
        
    range_header = request.headers.get("range")
    headers = {"User-Agent": "Mozilla/5.0"}
    if range_header:
        headers["Range"] = range_header
        
    for attempt in range(2):
        try:
            req = urllib.request.Request(stream_url, headers=headers)
            resp = urllib.request.urlopen(req, timeout=10)
            content_length = resp.headers.get("Content-Length")
            content_type = resp.headers.get("Content-Type", "audio/mp4")
            content_range = resp.headers.get("Content-Range")
            status_code = 206 if range_header else 200
            
            def iter_content():
                try:
                    while chunk := resp.read(64 * 1024):
                        yield chunk
                finally:
                    resp.close()
                    
            res_headers = {
                "Accept-Ranges": "bytes",
                "Content-Type": content_type,
                "Cache-Control": "public, max-age=14400"
            }
            if content_length:
                res_headers["Content-Length"] = content_length
            if content_range:
                res_headers["Content-Range"] = content_range
                
            return StreamingResponse(iter_content(), status_code=status_code, headers=res_headers)
        except urllib.error.HTTPError as he:
            if attempt == 0 and he.code in (403, 410):
                logger.info(f"Stream {video_id} received HTTP {he.code}, re-extracting fresh stream...")
                YOUTUBE_STREAM_CACHE.pop(video_id, None)
                stream_url = get_youtube_audio_url(video_id, force_refresh=True)
                if not stream_url:
                    break
                continue
            logger.warning(f"Upstream HTTP error {he.code} for {video_id}")
            break
        except Exception as e:
            logger.warning(f"Proxy stream error for {video_id}: {e}")
            break
    return RedirectResponse(url=f"/api/resolve/audio?query={urllib.parse.quote(video_id)}", status_code=307)

def _same_title_songs(songs: list, title: str, artist: str = "") -> list:
    """Songs that really are `title`, those by `artist` first. A replacement must never
    be a different song playing under the wanted song's name."""
    def key(text: str) -> str:
        return _phonetic_key(re.split(r"\s[-–|]\s", _strip_brackets(text))[0])

    wanted = key(title)
    # A title in another script cannot be compared with the romanised one in the catalog
    if not wanted or not re.search(r"[a-z0-9]", wanted):
        return list(songs or [])

    def same(song: dict) -> bool:
        found = key(song.get("title", ""))
        if not found:
            return False
        short, long = sorted((wanted, found), key=len)
        return found == wanted or (len(short) >= 5 and long.startswith(short)) \
            or (len(short) >= 5 and difflib.SequenceMatcher(None, wanted, found).ratio() >= 0.8)

    names = {w for w in re.findall(r"\w+", (artist or "").lower()) if len(w) > 2}
    def other_artist(song: dict) -> bool:
        return not names & set(re.findall(r"\w+", str(song.get("artist", "")).lower()))
    def changed_version(song: dict) -> bool:
        words = set(re.findall(r"\w+", str(song.get("title", "")).lower())) - set(re.findall(r"\w+", title.lower()))
        return bool(words & {"karaoke", "instrumental", "backing", "cover", "tribute", "remix", "lofi", "slowed", "reverb", "ringtone"})
    return sorted((s for s in songs or [] if same(s)),
                  key=lambda s: (changed_version(s), other_artist(s), key(s.get("title", "")) != wanted))

@app.get("/api/resolve/audio")
def resolve_audio_endpoint(title: str = "", artist: str = "", query: str = "", redirect: bool = False):
    """Details of a playable stream or, with redirect=true (what downloads ask for), the audio itself."""
    if redirect:
        return resolve_stream(title=title, artist=artist, query=query)
    return resolve_audio(title=title, artist=artist, query=query)

def resolve_audio(title: str = "", artist: str = "", query: str = ""):
    """Universal audio fallback resolver: Finds working stream on JioSaavn or YouTube Music."""
    search_q = query.strip() or f"{title} {artist}".strip()
    if not search_q:
        raise HTTPException(status_code=400, detail="Missing query")
        
    # 1. Try JioSaavn first for 320kbps studio stream
    try:
        saavn_songs = _same_title_songs(online_search(search_q, n=8, type="songs"), title, artist)
        for s in saavn_songs:
            if s.get("stream_url"):
                return {
                    "found": True,
                    "source": "jiosaavn",
                    "badge": "Studio 320k",
                    "stream_url": s["stream_url"],
                    "cover_url": s.get("cover_url", ""),
                    "title": s.get("title", ""),
                    "artist": s.get("artist", "")
                }
    except Exception as e:
        print("Saavn fallback search error:", e)
        
    # 2. Try YouTube Music safety net
    try:
        yt_songs = _same_title_songs(search_youtube_music(search_q, limit=3), title, artist)
        if yt_songs:
            top = yt_songs[0]
            return {
                "found": True,
                "source": "youtube",
                "badge": "YouTube HQ",
                "stream_url": top["stream_url"],
                "cover_url": top.get("cover_url", ""),
                "title": top.get("title", ""),
                "artist": top.get("artist", "")
            }
    except Exception as e:
        logger.warning(f"YouTube fallback search error: {e}")

    # 3. Try Apple iTunes official preview safety net
    try:
        itunes_songs = _same_title_songs(search_itunes(search_q, limit=5), title, artist)
        if itunes_songs:
            top = itunes_songs[0]
            return {
                "found": True,
                "source": "itunes",
                "badge": "Studio HQ",
                "stream_url": top["stream_url"],
                "cover_url": top.get("cover_url", ""),
                "title": top.get("title", ""),
                "artist": top.get("artist", "")
            }
    except Exception as e:
        logger.warning(f"iTunes fallback search error: {e}")
        
    return {"found": False, "stream_url": ""}

@app.api_route("/api/resolve/stream", methods=["GET", "HEAD"])
def resolve_stream(title: str = "", artist: str = "", query: str = ""):
    """Directly 307 redirects to playable audio stream for room playback."""
    data = resolve_audio(title=title, artist=artist, query=query)
    if data and data.get("found") and data.get("stream_url"):
        return RedirectResponse(url=data["stream_url"], status_code=307)
    raise HTTPException(status_code=404, detail="Audio stream not found")

def _canonical_language(language: str) -> str:
    value = re.sub(r"[^a-z0-9-]", "", str(language or "").lower().strip())
    code_map = {
        "ta": "tamil", "te": "telugu", "hi": "hindi", "ml": "malayalam",
        "kn": "kannada", "pa": "punjabi", "en": "english", "bn": "bengali",
        "mr": "marathi", "gu": "gujarati",
    }
    if value in code_map:
        return code_map[value]
    for canonical, aliases in LANG_KEYWORDS.items():
        if value == canonical or value in aliases:
            return canonical
    return value

def _song_matches_language(song: dict, language: str) -> bool:
    """Match only songs with language metadata or a language identifiable from title/album."""
    wanted = _canonical_language(language)
    if not wanted:
        return True

    source_language = song.get("language")
    if isinstance(source_language, (list, tuple, set)):
        language_values = source_language
    elif source_language:
        language_values = re.split(r"[,/|]", str(source_language))
    else:
        language_values = []

    canonical_values = [_canonical_language(value) for value in language_values]
    if wanted in canonical_values:
        return True
    known_languages = set(LANG_KEYWORDS)
    if any(value in known_languages for value in canonical_values):
        return False

    detected = detect_song_language(
        title=song.get("title", ""),
        album=song.get("album", ""),
    )
    return _canonical_language(detected) == wanted

def _explicit_search_language(query: str) -> str:
    query_lower = (query or "").lower()
    for canonical, aliases in LANG_KEYWORDS.items():
        for keyword in (canonical, *aliases):
            if re.search(r"(?<!\w)" + re.escape(keyword) + r"(?!\w)", query_lower):
                return canonical
    return ""

MAX_SEARCH_QUERY_LENGTH = 120
SEARCH_FETCH_TIMEOUT = 5
# Below this many preferred-language songs (i.e. none), search shows every language instead.
MIN_STRICT_RESULTS = 1
OBSCURE_PLAY_COUNT = 10_000
# With fewer songs than this, search also asks YouTube Music.
MIN_RESULTS_BEFORE_YT = 5

_COMPILATION_RE = re.compile(
    r"\b(hits?|best of|top \d+|love notes|anthems?|collection|playlist|jukebox|rewind|powerhouse|"
    r"evergreen|essentials?|world music day|travel songs|mass hero|super-dance|kondattam?)\b", re.I)

def _strip_brackets(text: str) -> str:
    return re.sub(r"\([^)]*\)|\[[^\]]*\]", "", text or "").strip()

def _phonetic_key(text: str) -> str:
    """Spelling-insensitive key for romanised Indian titles, so "kannana kanne",
    "Kannaana Kanney" and "munbey va" / "Munbe Vaa" compare equal."""
    t = re.sub(r"[^\w\s]", " ", _strip_brackets(text).lower())
    t = re.sub(r"ey\b", "e", t)
    t = t.replace("ee", "i").replace("oo", "u")
    for a, b in (("zh", "l"), ("th", "t"), ("dh", "d"), ("w", "v")):
        t = t.replace(a, b)
    t = re.sub(r"(\D)\1+", r"\1", t)
    return re.sub(r"\s+", "", t)

def _is_compilation(album: str) -> bool:
    return bool(_COMPILATION_RE.search(album or ""))

def _popularity(song: dict) -> float:
    """0 (unknown or never played) to about 1 (hundreds of millions of plays)."""
    return min(math.log10((song.get("play_count") or 0) + 1) / 9, 1.0)

def _album_is_the_better_match(album_songs: list, songs: list, query: str) -> bool:
    """A cover EP or a single named after a hit song is not what the listener wants:
    reject it when a song with that title is far more popular than anything on it."""
    key = _phonetic_key(query)
    album_ids = {s.get("id") for s in album_songs}
    best_song = max((s.get("play_count") or 0 for s in songs
                     if s.get("id") not in album_ids and _phonetic_key(s.get("title", "")) == key), default=0)
    best_on_album = max((s.get("play_count") or 0 for s in album_songs), default=0)
    return best_song <= best_on_album * 5

_FROM_MOVIE_RE = re.compile(r"\(\s*from\s+[\"'“”‘’]+(.+?)[\"'“”‘’]+\s*\)", re.I)

def _find_song_album(song: dict, known_songs: List[dict]) -> Optional[dict]:
    """The movie/album a song belongs to, with its tracklist, or None for a lone single.

    Songs are often listed under a single or a "best of" compilation. When the title names
    the movie, e.g. Hukum (From "Jailer"), that movie's album is preferred."""
    language = (song.get("language") or "").lower()
    song_key = _phonetic_key((song.get("title") or "").split(" - ")[0])
    own_id = str(song.get("album_id") or "")
    candidate_ids = []
    album_name = song.get("album") or ""
    movie = _FROM_MOVIE_RE.search(song.get("title") or "") or _FROM_MOVIE_RE.search(album_name)
    if movie and _phonetic_key(movie.group(1)) != _phonetic_key(album_name):
        movie_key = _phonetic_key(movie.group(1))
        candidate_ids += [str(s["album_id"]) for s in known_songs
                          if s.get("album_id") and _phonetic_key(s.get("album", "")) == movie_key
                          and "(from " not in s["album"].lower()
                          and (s.get("language") or "").lower() == language]
        if not candidate_ids:
            q = urllib.parse.quote(f"{movie.group(1)} {language}".strip())
            found = fetch_json_safe(
                f"https://www.jiosaavn.com/api.php?__call=search.getAlbumResults&q={q}&_format=json&api_version=4&ctx=android&n=8&p=1",
                timeout=SEARCH_FETCH_TIMEOUT, retries=0) or {}
            candidate_ids += [str(a.get("id")) for a in found.get("results", [])
                              if a.get("id") and "(from " not in clean_html(a.get("title", "")).lower()
                              and _phonetic_key(clean_html(a.get("title", ""))) == movie_key
                              and (a.get("language") or language).lower() == language]
    # At most two guesses at the movie, then the album the song is filed under.
    for album_id in list(dict.fromkeys(candidate_ids))[:2] + ([own_id] if own_id else []):
        detail = fetch_json_safe(
            f"https://www.jiosaavn.com/api.php?__call=content.getAlbumDetails&albumid={album_id}&_format=json&api_version=4&ctx=android",
            timeout=SEARCH_FETCH_TIMEOUT, retries=0) or {}
        tracks = [format_saavn_song(x) for x in detail.get("list") or []]
        if len(tracks) < 2 or not detail.get("title"):
            continue
        if album_id != own_id and not any(_phonetic_key(t["title"]).startswith(song_key) for t in tracks):
            continue  # same movie name, but not the album this song is on
        year = str(detail.get("year") or song.get("year") or "")
        parts = ["Album", f"{len(tracks)} Songs"] + ([year] if year else [])
        if language and language != "unknown":
            parts.append(language.capitalize())
        return {
            "id": album_id,
            "title": clean_html(detail["title"]),
            "artist": clean_html(detail.get("subtitle") or song.get("artist") or ""),
            "year": year,
            "language": language,
            "cover_url": fix_cover_url(detail.get("image") or song.get("cover_url") or ""),
            "subtitle": " • ".join(parts),
            "songs": tracks,
        }
    return None

@app.get("/api/online/search/all")
def online_search_all(q: str = "", n: int = 25, p: int = 1, include_yt: bool = False, lang: str = "", pref_lang: str = "tamil"):
    """Full multi-category search.

    Language rules:
    - lang=<language> (a chip) or a language named in the query: only that language.
    - lang=all: every language, the preferred language ranked first.
    - lang not sent: the preferred language only, unless that finds no songs at all;
      then every language, preferred first (so a Tamil listener searching "Kesariya"
      still finds it).
    """
    # Very long input is never a real song name and only slows the upstream API down.
    query = q.strip()[:MAX_SEARCH_QUERY_LENGTH]
    if not query:
        return {"top_result": None, "songs": [], "yt_songs": [], "artists": [], "albums": [], "playlists": [], "is_movie_query": False, "page": 1, "has_more": False, "did_you_mean": None}

    target_lang = (lang or "").lower().strip()
    preferred_lang = (pref_lang or "tamil").split(",")[0].lower().strip()
    query_lang = _explicit_search_language(query)
    # An explicit language chip wins; then a language named in the query; then the saved preference.
    if target_lang and target_lang != "all":
        effective_lang, strict_required = target_lang, True
    elif query_lang:
        effective_lang, strict_required = query_lang, True
    else:
        effective_lang, strict_required = preferred_lang, False
    effective_lang = _canonical_language(effective_lang)
    # With the "All" chip the preferred language is only used for ranking.
    is_strict_filter = strict_required or (effective_lang != "all" and target_lang != "all")

    search_all_cache_key = f"search_all_{query.lower()}_{n}_{p}_{include_yt}_{target_lang}_{preferred_lang}"
    cached_all = SEARCH_LRU_CACHE.get(search_all_cache_key)
    if cached_all is not None:
        return cached_all

    encoded_q = urllib.parse.quote(query)
    has_lang_in_query = query_lang == effective_lang
    lang_query = query if (effective_lang == "all" or has_lang_in_query) else f"{query} {effective_lang}"
    encoded_lang_q = urllib.parse.quote(lang_query)

    # Fast-path for page > 1 pagination (infinite scroll / load more)
    if p > 1:
        search_encoded = encoded_lang_q if (is_strict_filter and not has_lang_in_query) else encoded_q
        url_songs = f"https://www.jiosaavn.com/api.php?__call=search.getResults&q={search_encoded}&_format=json&api_version=4&ctx=android&n={n}&p={p}"
        data_songs = fetch_json_safe(url_songs, timeout=SEARCH_FETCH_TIMEOUT, retries=1) or {}
        raw_songs = data_songs.get("results", [])
        saavn_songs = [format_saavn_song(s) for s in raw_songs]
        if is_strict_filter:
            strict_songs = [s for s in saavn_songs if _song_matches_language(s, effective_lang)]
            if strict_required or len(strict_songs) >= MIN_STRICT_RESULTS:
                saavn_songs = strict_songs
        p_res = {
            "top_result": None,
            "is_movie_query": False,
            "movie_playlist": None,
            "songs": saavn_songs,
            "yt_songs": [],
            "artists": [],
            "albums": [],
            "playlists": [],
            "page": p,
            "has_more": len(raw_songs) >= n,
            "did_you_mean": None
        }
        SEARCH_LRU_CACHE.set(search_all_cache_key, p_res, ttl=600)
        return p_res

    # Search should answer in a few seconds: shorter timeouts and one retry instead of
    # the default 3 attempts x 7s, which let a single slow request stall the whole page.
    fetch_fast = lambda url: fetch_json_safe(url, timeout=SEARCH_FETCH_TIMEOUT, retries=1)

    url_auto = f"https://www.jiosaavn.com/api.php?__call=autocomplete.get&query={encoded_lang_q if effective_lang != 'all' else encoded_q}&_format=json&_marker=0&ctx=android"
    url_songs = f"https://www.jiosaavn.com/api.php?__call=search.getResults&q={encoded_q}&_format=json&api_version=4&ctx=android&n={n}&p=1"
    url_wild = f"https://www.jiosaavn.com/api.php?__call=search.getResults&q={encoded_q}*&_format=json&api_version=4&ctx=android&n={n}&p=1"
    url_albs = f"https://www.jiosaavn.com/api.php?__call=search.getAlbumResults&q={encoded_q}&_format=json&api_version=4&ctx=android&n=8&p=1"

    futures = {}
    with ThreadPoolExecutor(max_workers=7) as executor:
        futures["auto"] = executor.submit(fetch_fast, url_auto)
        futures["songs"] = executor.submit(fetch_fast, url_songs)
        futures["wild"] = executor.submit(fetch_fast, url_wild)
        futures["albs"] = executor.submit(fetch_fast, url_albs)
        if effective_lang != "all" and not has_lang_in_query:
            url_lang_songs = f"https://www.jiosaavn.com/api.php?__call=search.getResults&q={encoded_lang_q}&_format=json&api_version=4&ctx=android&n={n}&p=1"
            url_lang_albs = f"https://www.jiosaavn.com/api.php?__call=search.getAlbumResults&q={encoded_lang_q}&_format=json&api_version=4&ctx=android&n=8&p=1"
            futures["lang_songs"] = executor.submit(fetch_fast, url_lang_songs)
            futures["lang_albs"] = executor.submit(fetch_fast, url_lang_albs)
        if include_yt:
            futures["yt"] = executor.submit(search_youtube_music, lang_query, 12)
        
        data_auto = futures["auto"].result() or {}
        data_songs = futures["songs"].result() or {}
        data_wild = futures["wild"].result() or {}
        data_albums = futures["albs"].result() or {}
        data_lang_songs = (futures["lang_songs"].result() or {}) if "lang_songs" in futures else {}
        data_lang_albums = (futures["lang_albs"].result() or {}) if "lang_albs" in futures else {}
        yt_songs = (futures["yt"].result() or []) if "yt" in futures else []

    # Merge JioSaavn Songs (deduplicated, prioritizing preferred language matches first)
    raw_songs = []
    seen_raw_ids = set()
    combined_raw = []
    if "lang_songs" in futures and data_lang_songs.get("results"):
        combined_raw.extend(data_lang_songs.get("results", []))
    combined_raw.extend(data_wild.get("results", []))
    combined_raw.extend(data_songs.get("results", []))

    for s in combined_raw:
        sid = s.get("id") or s.get("title")
        if sid and sid not in seen_raw_ids:
            seen_raw_ids.add(sid)
            raw_songs.append(s)

    saavn_songs = [format_saavn_song(s) for s in raw_songs]

    # Relevance re-ranking: Prioritize song name over artist name + give preference to recommendation primary language OVER original language
    q_lower = query.lower().strip()
    q_key = _phonetic_key(query)
    # Filler words say what you want, not what it is called.
    q_words = [w for w in q_lower.split() if w not in ("song", "songs", "movie", "film", "video", "audio", "lyrics")]
    def song_relevance_score(s):
        # Compare titles without "(From ...)" / "[Remix]" parts so "Hukum (From "Jailer")"
        # counts as an exact match for "hukum".
        t = _strip_brackets(s.get("title", "")).lower().strip() or s.get("title", "").lower().strip()
        a = s.get("artist", "").lower().strip()
        s_lang = (s.get("language") or "").lower().strip()
        s_alb = (s.get("album") or "").lower().strip()
        score = 20

        full_title = s.get("title", "").lower()

        # Song title matches first, then title + artist/album words, then artist-only.
        if t == q_lower:
            score = 0
        elif len(q_words) > 1 and any(q_key in (_phonetic_key(t + n), _phonetic_key(n + t)) for n in a.split(",")):
            score = 0.1  # exactly "title artist": "believer imagine dragons"
        elif q_key and _phonetic_key(t) == q_key:
            score = 0.3
        elif t.startswith(q_lower):
            score = 1
        elif any(w.startswith(q_lower) for w in t.split()):
            score = 2
        elif q_lower in t:
            score = 3
        elif len(q_words) > 1 and any(len(w) >= 3 and w in full_title for w in q_words) and all(w in f"{full_title} {a} {s_alb}" for w in q_words):
            score = 4  # "hukum anirudh", "monica coolie"
        elif a == q_lower:
            score = 10
        elif a.startswith(q_lower):
            score = 11
        elif any(w.startswith(q_lower) for w in a.split()):
            score = 12
        elif q_lower in a:
            score = 13

        # Popularity can lift a hit about one level, so the known version beats covers.
        # Artist-only and loose matches keep the order the music service returned.
        if score <= 4:
            score -= 1.5 * _popularity(s)

        # Language priority boost: Recommendation primary language is ranked above original language
        if effective_lang != "all":
            is_pref = (s_lang == effective_lang or effective_lang in t or effective_lang in s_alb)
            if is_strict_filter:
                score = score - 30 if is_pref else score + 30
            else:
                # "All" chip: the preferred language only breaks ties, so an exact
                # title match in any language still beats a partial match.
                score = score - 0.5 if is_pref else score
        # An upload almost nobody plays (often a cover or a re-upload) goes behind the
        # well-known version.
        plays = s.get("play_count")
        if plays is not None and plays < OBSCURE_PLAY_COUNT:
            score += 0.75
        return score

    if is_strict_filter:
        strict_songs = [s for s in saavn_songs if _song_matches_language(s, effective_lang)]
        if strict_required or len(strict_songs) >= MIN_STRICT_RESULTS:
            saavn_songs = strict_songs
            yt_songs = [s for s in yt_songs if _song_matches_language(s, effective_lang)]
        else:
            # Hardly anything in the preferred language: show every language instead of an
            # empty page. song_relevance_score reads is_strict_filter, so ranking softens too.
            is_strict_filter = False

    saavn_songs.sort(key=song_relevance_score)
    all_versions = list(saavn_songs)

    # Deduplicate near-identical tracks with different JioSaavn IDs (preserving Rathinamo versions)
    deduped_saavn = []
    kept_by_title = {}
    def _year_of(song):
        year = _safe_int(song.get("year"))
        return year if year and year > 1900 else 9999
    for s in saavn_songs:
        t_raw = (s.get("title") or "").lower().strip()
        if "rathinamo" in t_raw:
            deduped_saavn.append(s)
            continue
        t_norm = re.sub(r'\([^)]*\)|\[[^\]]*\]', '', t_raw).strip()
        t_norm = re.sub(r'\s*-\s*(tamil|telugu|hindi|malayalam|kannada|english|audio|lyric|video).*$', '', t_norm).strip()
        t_norm = re.sub(r'\s+', ' ', t_norm)
        artists = [a.strip() for a in (s.get("artist") or "").lower().split(",")]
        s_language = s.get("language") or ""
        # Deduplicate the same song across different languages (same title and lead artist),
        # keeping the highest-ranked version. Title alone is not enough: a cover with the
        # same name would hide the original.
        # Credits are listed in a different order on each release, so within one language any
        # shared artist counts; dubbed versions share a composer, so those need the same lead.
        kept_at = next((at for at, names, language in kept_by_title.get(t_norm, [])
                        if names[0] == artists[0] or (language == s_language and set(names) & set(artists))), None)
        if t_norm and kept_at is not None:
            # Same song listed again (often inside a later compilation). Keep the ranked
            # position but show the original album: not a compilation, not a single, then earliest.
            kept = deduped_saavn[kept_at]
            same_language = (kept.get("language") or "") == (s.get("language") or "")
            def release_order(song):
                album = song.get("album") or ""
                return (_is_compilation(album), "(from " in album.lower(), _year_of(song))
            if same_language and release_order(s) < release_order(kept):
                deduped_saavn[kept_at] = s
            continue
        if t_norm:
            kept_by_title.setdefault(t_norm, []).append((len(deduped_saavn), artists, s_language))
        deduped_saavn.append(s)
    saavn_songs = deduped_saavn

    # Special pairing for Rathinamo: ensure both Male and Female versions are featured prominently without duplicates
    if "rathinamo" in query.lower():
        male_s = next((s for s in saavn_songs if "male" in s["title"].lower()), None)
        female_s = next((s for s in saavn_songs if "female" in s["title"].lower()), None)
        seen_r_ids = set()
        ordered_rathinamo = []
        if male_s and male_s["id"] not in seen_r_ids:
            ordered_rathinamo.append(male_s)
            seen_r_ids.add(male_s["id"])
        if female_s and female_s["id"] not in seen_r_ids:
            ordered_rathinamo.append(female_s)
            seen_r_ids.add(female_s["id"])
        for s in saavn_songs:
            if s["id"] not in seen_r_ids:
                ordered_rathinamo.append(s)
                seen_r_ids.add(s["id"])
        saavn_songs = ordered_rathinamo

    # The main catalog has almost nothing (e.g. "believer imagine dragons"): ask YouTube Music too.
    if not yt_songs and len(saavn_songs) < MIN_RESULTS_BEFORE_YT and not strict_required:
        try:
            yt_songs = search_youtube_music(query, 10) or []
        except Exception as e:
            logger.warning(f"YouTube top-up search failed: {e}")
        if is_strict_filter:
            yt_songs = [s for s in yt_songs if _song_matches_language(s, effective_lang)]

    # Combine songs: Studio official releases first, YouTube Music tracks next
    combined_songs = list(saavn_songs)
    existing_titles = {s["title"].lower().strip() for s in saavn_songs}
    for ys in yt_songs:
        # Check if YT title is rathinamo and differentiate
        y_title = ys["title"]
        if "rathinamo" in y_title.lower() and "female" not in y_title.lower() and "remix" not in y_title.lower():
            ys["title"] = "Rathinamo (Male Version)"
        if ys["title"].lower().strip() not in existing_titles:
            combined_songs.append(ys)
        elif "remix" in ys["title"].lower() or "cover" in ys["title"].lower() or "live" in ys["title"].lower():
            combined_songs.append(ys)

    # Re-sort combined_songs to ensure song title matches lead over artist-only matches
    combined_songs.sort(key=song_relevance_score)

    # ================= MOVIE PLAYLIST DETECTION =================
    def clean_title_for_cmp(t):
        t = re.sub(r'\(.*?\)|\[.*?\]', '', t).strip().lower()
        t = re.sub(r'[-–—:.]', ' ', t)
        return re.sub(r'\s+', ' ', t).strip()

    q_clean = clean_title_for_cmp(query)
    movie_album = None
    movie_album_id = None

    candidates = list(data_lang_albums.get("results", [])) + list(data_albums.get("results", []))
    for a in data_auto.get("albums", {}).get("data", []):
        if not any(str(c.get("id")) == str(a.get("id")) for c in candidates):
            candidates.append(a)

    # Prefer recommendation primary language over original language soundtrack if multiple languages exist
    if effective_lang != "all":
        candidates.sort(key=lambda a: 0 if (effective_lang in (a.get("language", "") or a.get("title", "")).lower()) else 1)

    for alb in candidates:
        alb_title = clean_html(alb.get("title", ""))
        alb_clean = clean_title_for_cmp(alb_title)
        desc = (alb.get("description", "") or "").lower()
        more = alb.get("more_info", {}) if isinstance(alb.get("more_info"), dict) else {}
        song_count = int(more.get("song_count") or 1)
        
        is_exact = (q_clean == alb_clean)
        is_prefix = alb_clean.startswith(q_clean) and len(q_clean) >= 2 and len(alb_clean.split()) <= len(q_clean.split()) + 3
        has_multiple_songs = (song_count > 1)
        is_film = ("film" in desc or "soundtrack" in desc or "movie" in desc or more.get("is_movie") in (True, "true", "1", 1))

        alb_lang = clean_html(alb.get("language") or more.get("language", "")).lower().strip()
        lang_ok = (effective_lang == "all" or not alb_lang or alb_lang == "unknown" or effective_lang in alb_lang or effective_lang in alb_title.lower())
        if (is_exact and (has_multiple_songs or is_film) and lang_ok) or (is_prefix and has_multiple_songs and is_film and lang_ok):
            movie_album = alb
            movie_album_id = alb.get("id")
            break

    is_movie_query = False
    movie_playlist = None
    top_result = None

    if movie_album and movie_album_id:
        # Fetch the entire tracklist of the movie playlist
        detail_url = f"https://www.jiosaavn.com/api.php?__call=content.getAlbumDetails&albumid={movie_album_id}&_format=json&api_version=4&ctx=android"
        album_detail = fetch_json_safe(detail_url, timeout=SEARCH_FETCH_TIMEOUT, retries=0) or {}
        raw_movie_songs = album_detail.get("list", [])
        movie_songs = [format_saavn_song(s) for s in raw_movie_songs]
        if len(movie_songs) > 1 and _album_is_the_better_match(movie_songs, combined_songs, query):
            is_movie_query = True
            m_title = clean_html(album_detail.get("title") or movie_album.get("title"))
            m_music = clean_html(album_detail.get("subtitle") or movie_album.get("music") or "Original Motion Picture Soundtrack")
            m_year = album_detail.get("year") or movie_album.get("year", "")
            m_cover = fix_cover_url(album_detail.get("image") or movie_album.get("image", ""))
            
            movie_playlist = {
                "id": str(movie_album_id),
                "title": m_title,
                "artist": m_music,
                "year": m_year,
                "cover_url": m_cover,
                "track_count": len(movie_songs),
                "songs": movie_songs
            }

            top_result = {
                "type": "playlist",
                "is_movie": True,
                "id": str(movie_album_id),
                "title": f"{m_title} (Movie Playlist)",
                "subtitle": f"Movie Playlist • {len(movie_songs)} Songs • {m_year} • {m_music}",
                "cover_url": m_cover,
                "extra": "Movie Playlist",
                "song": movie_songs[0] if movie_songs else None,
                "songs": movie_songs
            }

            # Prepend the movie's songs at the top in album playlist order:
            existing_ids = {s["id"] for s in movie_songs}
            remaining_songs = [s for s in combined_songs if s["id"] not in existing_ids]
            combined_songs = movie_songs + remaining_songs

    # If NOT a movie query (it is a SONG query):
    if not is_movie_query:
        if "rathinamo" in query.lower() and saavn_songs:
            male_s = next((s for s in saavn_songs if "male" in s["title"].lower()), None)
            female_s = next((s for s in saavn_songs if "female" in s["title"].lower()), None)
            chosen = male_s or saavn_songs[0]
            top_result = {
                "type": "song",
                "is_movie": False,
                "id": chosen["raw_id"],
                "title": "Rathinamo (Male & Female Versions)",
                "subtitle": "Song • Saurav Srisan (Male Version) & Tanisha Gnanavel (Female Version)",
                "cover_url": chosen["cover_url"],
                "extra": "Song",
                "song": chosen
            }
        else:
            top_list = data_auto.get("topquery", {}).get("data", [])
            valid_top = None
            if top_list:
                raw_top = top_list[0]
                t_type = raw_top.get("type", "song")
                t_title = clean_html(raw_top.get("title", ""))
                t_image = fix_cover_url(raw_top.get("image", ""))
                t_id = raw_top.get("id", "")

                t_title_lower = t_title.lower().strip()
                # Verify that top_result actually matches the search query!
                matches_query = (
                    q_lower in t_title_lower or
                    any(w.startswith(q_lower) for w in t_title_lower.split()) or
                    (len(q_lower) >= 3 and any(qw in t_title_lower for qw in q_lower.split()))
                )

                if matches_query:
                    matched_song = None
                    if t_type == "song":
                        for s in combined_songs:
                            if s["raw_id"] == str(t_id) or s["title"].lower() == t_title.lower():
                                matched_song = s
                                break
                        if not matched_song and combined_songs:
                            matched_song = combined_songs[0]

                    valid_top = {
                        "type": t_type,
                        "is_movie": False,
                        "id": str(t_id),
                        "title": t_title,
                        "subtitle": clean_html(raw_top.get("description", "") or raw_top.get("extra", "") or t_type.capitalize()),
                        "cover_url": t_image,
                        "extra": raw_top.get("extra", ""),
                        "song": matched_song
                    }

            # A song search shows the song itself; its movie album is returned as song_album.
            song_title_match = next((s for s in combined_songs if song_relevance_score(s) <= 3), None)
            if not song_title_match and valid_top and valid_top["type"] != "song":
                top_result = valid_top
            else:
                chosen = song_title_match or (valid_top or {}).get("song") or (combined_songs[0] if combined_songs else None)
                if chosen:
                    top_result = {
                        "type": "song",
                        "is_movie": False,
                        "id": chosen["raw_id"],
                        "title": chosen["title"],
                        "subtitle": f"Song • {chosen['artist']}",
                        "cover_url": chosen["cover_url"],
                        "song": chosen,
                        "extra": "Song"
                    }

    song_album = None
    if top_result and top_result["type"] == "song" and top_result.get("song"):
        song_album = _find_song_album(top_result["song"], all_versions)

    # Format Artists
    formatted_artists = []
    for a in data_auto.get("artists", {}).get("data", []):
        formatted_artists.append({
            "id": str(a.get("id", "")),
            "name": clean_html(a.get("title", "")),
            "cover_url": fix_cover_url(a.get("image", "")),
            "subtitle": "Artist",
            "description": a.get("description", "")
        })

    # The artist you searched for first; joint credits ("A & B", "A, B") last.
    top_artist = next((t for t in data_auto.get("topquery", {}).get("data", []) if t.get("type") == "artist"), None)
    if top_artist and not any(a["id"] == str(top_artist.get("id", "")) for a in formatted_artists):
        formatted_artists.insert(0, {
            "id": str(top_artist.get("id", "")),
            "name": clean_html(top_artist.get("title", "")),
            "cover_url": fix_cover_url(top_artist.get("image", "")),
            "subtitle": "Artist",
            "description": top_artist.get("description", "")
        })
    formatted_artists.sort(key=lambda a: bool(re.search(r"[,&/]", a["name"])))

    # Format Albums (merge recommended-language albums + general albums, prioritized by effective_lang)
    formatted_albums = []
    seen_album_ids = set()
    if song_album:
        formatted_albums.append({k: v for k, v in song_album.items() if k != "songs"})
        seen_album_ids.add(song_album["id"])

    album_source = (
        list(data_lang_albums.get("results", []))
        + list(data_albums.get("results", []))
        + list(data_auto.get("albums", {}).get("data", []))
    )
    for alb in album_source:
        alb_id = str(alb.get("id", ""))
        if not alb_id or alb_id in seen_album_ids:
            continue
        seen_album_ids.add(alb_id)
        year_str = alb.get("more_info", {}).get("year", "") if isinstance(alb.get("more_info"), dict) else alb.get("year", "")
        song_cnt = alb.get("more_info", {}).get("song_count", "") if isinstance(alb.get("more_info"), dict) else ""
        alb_lang = clean_html(alb.get("language") or (alb.get("more_info", {}).get("language", "") if isinstance(alb.get("more_info"), dict) else "")).lower().strip()
        sub = f"Movie Playlist • {song_cnt} Songs" if song_cnt and int(song_cnt) > 1 else (f"Album • {year_str}" if year_str else "Album")
        if alb_lang and alb_lang != "unknown":
            sub += f" • {alb_lang.capitalize()}"
        formatted_albums.append({
            "id": alb_id,
            "title": clean_html(alb.get("title", "")),
            "artist": clean_html(alb.get("music", "") or (alb.get("more_info", {}).get("music", "") if isinstance(alb.get("more_info"), dict) else "")),
            "year": str(year_str),
            "language": alb_lang,
            "cover_url": fix_cover_url(alb.get("image", "")),
            "subtitle": sub
        })
    if effective_lang != "all":
        formatted_albums.sort(key=lambda a: (
            0 if a.get("id") in ((top_result or {}).get("id"), (song_album or {}).get("id")) else 1,
            0 if (effective_lang in (a.get("language", "") or a.get("title", "")).lower()) else 1
        ))

    # Format Playlists
    formatted_playlists = []
    for pl in data_auto.get("playlists", {}).get("data", []):
        formatted_playlists.append({
            "id": str(pl.get("id", "")),
            "title": clean_html(pl.get("title", "")),
            "subtitle": clean_html(pl.get("description", "") or "Playlist"),
            "cover_url": fix_cover_url(pl.get("image", ""))
        })

    if not combined_songs and not top_result and not formatted_artists and not formatted_albums and not yt_songs:
        try:
            yt_songs = search_youtube_music(query, 10)
            if not combined_songs:
                combined_songs = yt_songs
        except Exception:
            pass

    # Did You Mean / Typo Suggestion Detection
    did_you_mean = None
    top_suggestions = data_auto.get("topquery", {}).get("data", [])
    # A query that exactly names a song in the results is not a typo.
    exact_title_hit = any(
        re.sub(r'\([^)]*\)|\[[^\]]*\]', '', (song.get("title") or "")).lower().strip() == q_lower
        for song in combined_songs
    )
    if top_suggestions and not exact_title_hit:
        raw_sug = clean_html(top_suggestions[0].get("title", "")).strip()
        base_sug = re.sub(r'\(.*?\)|\[.*?\]', '', raw_sug).split('-')[0].strip()
        if base_sug and base_sug.lower() != q_lower:
            ratio = difflib.SequenceMatcher(None, q_lower, base_sug.lower()).ratio()
            first_word_sug = base_sug.split()[0].lower() if base_sug.split() else ""
            first_ratio = difflib.SequenceMatcher(None, q_lower, first_word_sug).ratio() if first_word_sug else 0
            if ratio >= 0.65 or first_ratio >= 0.7 or (len(q_lower) >= 4 and q_lower in base_sug.lower()):
                did_you_mean = base_sug

    # If typo was detected and original search didn't locate a movie soundtrack, match via corrected keyword
    if did_you_mean and not is_movie_query:
        dym_clean = clean_title_for_cmp(did_you_mean)
        for alb in candidates:
            alb_title = clean_html(alb.get("title", ""))
            alb_clean = clean_title_for_cmp(alb_title)
            if alb_clean.startswith(dym_clean):
                movie_album = alb
                movie_album_id = alb.get("id")
                break
        if movie_album and movie_album_id:
            detail_url = f"https://www.jiosaavn.com/api.php?__call=content.getAlbumDetails&albumid={movie_album_id}&_format=json&api_version=4&ctx=android"
            album_detail = fetch_json_safe(detail_url, timeout=SEARCH_FETCH_TIMEOUT, retries=0) or {}
            raw_movie_songs = album_detail.get("list", [])
            movie_songs = [format_saavn_song(s) for s in raw_movie_songs]
            if len(movie_songs) > 1 and _album_is_the_better_match(movie_songs, combined_songs, did_you_mean):
                is_movie_query = True
                m_title = clean_html(album_detail.get("title") or movie_album.get("title"))
                m_music = clean_html(album_detail.get("subtitle") or movie_album.get("music") or "Original Motion Picture Soundtrack")
                m_year = album_detail.get("year") or movie_album.get("year", "")
                m_cover = fix_cover_url(album_detail.get("image") or movie_album.get("image", ""))
                top_result = {
                    "type": "playlist",
                    "is_movie": True,
                    "id": str(movie_album_id),
                    "title": f"{m_title} (Movie Playlist)",
                    "subtitle": f"Movie Playlist • {len(movie_songs)} Songs • {m_year} • {m_music}",
                    "cover_url": m_cover,
                    "extra": "Movie Playlist",
                    "song": movie_songs[0] if movie_songs else None,
                    "songs": movie_songs
                }
                movie_playlist = {
                    "id": str(movie_album_id),
                    "title": m_title,
                    "artist": m_music,
                    "year": m_year,
                    "cover_url": m_cover,
                    "track_count": len(movie_songs),
                    "songs": movie_songs
                }
                existing_ids = {s["id"] for s in movie_songs}
                combined_songs = movie_songs + [s for s in combined_songs if s["id"] not in existing_ids]

    if is_strict_filter:
        combined_songs = [s for s in combined_songs if _song_matches_language(s, effective_lang)]
        yt_songs = [s for s in yt_songs if _song_matches_language(s, effective_lang)]
        if movie_playlist:
            movie_playlist["songs"] = [
                s for s in movie_playlist.get("songs", [])
                if _song_matches_language(s, effective_lang)
            ]
            movie_playlist["track_count"] = len(movie_playlist["songs"])
        if top_result:
            if top_result.get("type") == "song":
                matched_top = next(
                    (
                        song for song in combined_songs
                        if str(song.get("raw_id") or song.get("id")) == str(top_result.get("id"))
                        or song.get("title", "").lower() == top_result.get("title", "").lower()
                    ),
                    None,
                )
                matched_top = matched_top or next(iter(combined_songs), None)
                if matched_top:
                    top_result.update({
                        "id": matched_top.get("raw_id") or matched_top.get("id"),
                        "title": matched_top.get("title"),
                        "subtitle": f"Song • {matched_top.get('artist') or 'Artist'}",
                        "cover_url": matched_top.get("cover_url", ""),
                        "song": matched_top,
                    })
                else:
                    top_result = None
            elif isinstance(top_result.get("song"), dict) and not _song_matches_language(top_result["song"], effective_lang):
                top_result["song"] = next(iter(combined_songs), None)
            if top_result and isinstance(top_result.get("songs"), list):
                top_result["songs"] = [
                    s for s in top_result["songs"]
                    if _song_matches_language(s, effective_lang)
                ]

    has_more = len(raw_songs) >= n

    # The typo correction or language filter above may have replaced the song.
    if not top_result or top_result.get("type") != "song":
        song_album = None

    search_payload = {
        "top_result": top_result,
        "song_album": song_album,
        "is_movie_query": is_movie_query,
        "movie_playlist": movie_playlist,
        "songs": combined_songs,
        "yt_songs": yt_songs,
        "artists": formatted_artists,
        "albums": formatted_albums,
        "playlists": formatted_playlists,
        "page": 1,
        "has_more": has_more,
        "did_you_mean": did_you_mean
    }
    SEARCH_LRU_CACHE.set(search_all_cache_key, search_payload, ttl=600)
    return search_payload

@app.get("/api/online/search/autocomplete")
def online_search_autocomplete(q: str = "", lang: str = "", pref_lang: str = "tamil"):
    """Instant predictive suggestions as user types, personalized to recommendation language."""
    query = q.strip()[:MAX_SEARCH_QUERY_LENGTH]
    if not query:
        return []

    # Same language rules as online_search_all: "all" ranks the preference first but hides nothing.
    target_lang = (lang or "").lower().strip()
    preferred_lang = (pref_lang or "tamil").split(",")[0].lower().strip()
    query_lang = _explicit_search_language(query)
    effective_lang = (
        target_lang if target_lang and target_lang != "all"
        else query_lang or preferred_lang
    )
    effective_lang = _canonical_language(effective_lang)
    is_strict_filter = effective_lang != "all" and (target_lang != "all" or bool(query_lang))

    auto_cache_key = f"auto_{query.lower()}_{target_lang}_{preferred_lang}"
    cached_auto = SEARCH_LRU_CACHE.get(auto_cache_key)
    if cached_auto is not None:
        return cached_auto

    url_main = f"https://www.jiosaavn.com/api.php?__call=autocomplete.get&query={urllib.parse.quote(query)}&_format=json&_marker=0&ctx=android"
    
    d = {}
    d_lang = {}
    if effective_lang != "all" and query_lang != effective_lang:
        url_lang = f"https://www.jiosaavn.com/api.php?__call=autocomplete.get&query={urllib.parse.quote(f'{query} {effective_lang}')}&_format=json&_marker=0&ctx=android"
        with ThreadPoolExecutor(max_workers=2) as executor:
            f_main = executor.submit(fetch_json_safe, url_main)
            f_lang = executor.submit(fetch_json_safe, url_lang)
            d = f_main.result() or {}
            d_lang = f_lang.result() or {}
    else:
        d = fetch_json_safe(url_main) or {}

    suggestions = []
    seen = set()

    # Prioritize preferred language topquery and albums first
    pref_top = d_lang.get("topquery", {}).get("data", []) if d_lang else []
    main_top = d.get("topquery", {}).get("data", [])
    for item in (pref_top + main_top):
        if is_strict_filter and item.get("type") == "song":
            more = item.get("more_info", {}) if isinstance(item.get("more_info"), dict) else {}
            if not _song_matches_language({
                "language": item.get("language") or more.get("language"),
                "title": clean_html(item.get("title", "")),
                "album": clean_html(item.get("album") or more.get("album", "")),
            }, effective_lang):
                continue
        key = item.get("title", "").lower()
        if key and key not in seen:
            seen.add(key)
            suggestions.append({
                "type": item.get("type", "query"),
                "id": str(item.get("id", "")),
                "title": clean_html(item.get("title", "")),
                "subtitle": clean_html(item.get("description", "") or item.get("extra", "") or item.get("type", "").capitalize()),
                "cover_url": fix_cover_url(item.get("image", ""))
            })

    # Artists
    for a in d.get("artists", {}).get("data", [])[:3]:
        key = a.get("title", "").lower()
        if key and key not in seen:
            seen.add(key)
            suggestions.append({
                "type": "artist",
                "id": str(a.get("id", "")),
                "title": clean_html(a.get("title", "")),
                "subtitle": "Artist",
                "cover_url": fix_cover_url(a.get("image", ""))
            })

    # Songs (preferred language tracks first)
    pref_songs = d_lang.get("songs", {}).get("data", []) if d_lang else []
    main_songs = d.get("songs", {}).get("data", [])
    if is_strict_filter:
        def autocomplete_song_matches(item):
            more = item.get("more_info", {}) if isinstance(item.get("more_info"), dict) else {}
            return _song_matches_language({
                "language": item.get("language") or more.get("language"),
                "title": clean_html(item.get("title", "")),
                "album": clean_html(item.get("album") or more.get("album", "")),
            }, effective_lang)
        pref_songs = [s for s in pref_songs if autocomplete_song_matches(s)]
        main_songs = [s for s in main_songs if autocomplete_song_matches(s)]
    for s in (pref_songs[:4] + main_songs[:4]):
        s_title = clean_html(s.get("title", ""))
        s_sub = clean_html(s.get("description", "") or "Song")
        if "rathinamo" in s_title.lower():
            if "female" in s_title.lower():
                s_title = "Rathinamo (Female Version)"
                s_sub = "Song · Tanisha Gnanavel, Saurav Srisan"
            elif "telugu" in s_title.lower():
                s_title = "Rathinamo (Telugu)"
            elif "yaarukkum" in s_title.lower():
                s_title = "Rathinamo X Yaarukkum Sollaama"
            else:
                s_title = "Rathinamo (Male Version)"
                s_sub = "Song · Saurav Srisan"
        key = s_title.lower()
        if key and key not in seen:
            seen.add(key)
            suggestions.append({
                "type": "song",
                "id": str(s.get("id", "")),
                "title": s_title,
                "subtitle": s_sub,
                "cover_url": fix_cover_url(s.get("image", ""))
            })

    # Albums (preferred language albums first)
    pref_albs = d_lang.get("albums", {}).get("data", []) if d_lang else []
    main_albs = d.get("albums", {}).get("data", [])
    for alb in (pref_albs[:3] + main_albs[:3]):
        key = alb.get("title", "").lower()
        if key and key not in seen:
            seen.add(key)
            suggestions.append({
                "type": "album",
                "id": str(alb.get("id", "")),
                "title": clean_html(alb.get("title", "")),
                "subtitle": clean_html(alb.get("description", "") or "Album"),
                "cover_url": fix_cover_url(alb.get("image", ""))
            })

    final_suggestions = suggestions[:10]
    SEARCH_LRU_CACHE.set(auto_cache_key, final_suggestions, ttl=600)
    return final_suggestions

@app.get("/api/wallpaper/resolve")
def resolve_wallpaper(title: str = "", artist: str = "", album: str = ""):
    """Resolves high-resolution artwork for Now Playing dynamic wallpaper without 404s."""
    q = f"{title} {artist}".strip() or album.strip()
    if not q:
        raise HTTPException(status_code=404, detail="No query provided")
    cache_key = f"wp_{q.lower()}"
    cached_url = COVER_RESOLVE_CACHE.get(cache_key)
    if cached_url:
        return RedirectResponse(url=cached_url)
    try:
        songs = online_search(q=q, n=3)
        for s in songs:
            cov = s.get("cover_url") or ""
            if cov and cov.startswith("http"):
                COVER_RESOLVE_CACHE.set(cache_key, cov, ttl=86400)
                return RedirectResponse(url=cov)
    except Exception:
        pass
    raise HTTPException(status_code=404, detail="Wallpaper not found")

@app.get("/api/stream")
def resolve_stream_redirect(id: str = ""):
    """Resolves and redirects to a playable audio stream URL for a given track ID."""
    raw = (id or "").strip()
    if raw.startswith("saavn_"):
        raw = raw[6:].strip()
    if raw and not raw.startswith(("local_", "yt_")):
        try:
            url = f"https://www.jiosaavn.com/api.php?__call=song.getDetails&pids={urllib.parse.quote(raw)}&_format=json&api_version=4&ctx=android"
            data = fetch_json_safe(url, timeout=6) or {}
            songs = data.get("songs") or ([data[raw]] if raw in data and isinstance(data[raw], dict) else [])
            if songs:
                formatted = format_saavn_song(songs[0])
                if formatted.get("stream_url"):
                    return RedirectResponse(url=formatted["stream_url"])
        except Exception:
            pass
    raise HTTPException(status_code=404, detail="Stream not found")

@app.get("/api/online/song/{song_id}")
def online_song_details(song_id: str):
    """One JioSaavn song by id (with or without the "saavn_" prefix). Used by shared
    song links: https://<server>/?song=<id>."""
    raw = song_id.strip()
    if raw.startswith("saavn_"):
        raw = raw[6:]
    if not re.fullmatch(r"[A-Za-z0-9_-]{1,40}", raw or ""):
        raise HTTPException(status_code=400, detail="Invalid song id")
    cache_key = f"song_{raw}"
    cached = SEARCH_LRU_CACHE.get(cache_key)
    if cached is not None:
        return dict(cached)
    url = f"https://www.jiosaavn.com/api.php?__call=song.getDetails&pids={urllib.parse.quote(raw)}&_format=json&api_version=4&ctx=android"
    data = fetch_json_safe(url, timeout=6) or {}
    songs = data.get("songs") or ([data[raw]] if isinstance(data.get(raw), dict) else [])
    if not songs:
        raise HTTPException(status_code=404, detail="Song not found")
    song = format_saavn_song(songs[0])
    if not song.get("stream_url"):
        raise HTTPException(status_code=404, detail="Song not playable")
    SEARCH_LRU_CACHE.set(cache_key, dict(song), ttl=3600)
    return song

# Codes get typed by hand, so: capitals and digits only, without the look-alikes 0/O and 1/I.
SHARE_CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"

def new_share_code() -> str:
    return "".join(secrets.choice(SHARE_CODE_ALPHABET) for _ in range(8))

@app.post("/api/playlist/share")
def share_playlist(request: Request, body: JsonBody = Depends(read_json_body)):
    """Stores a shared playlist and returns its share_code.

    Everyone who gets the link knows the code, so a playlist shared by a signed-in user can
    only be changed by that user. Anyone else sharing it gets a new code for their own copy.
    With update_only, nothing new is ever created (used to keep shared copies up to date).
    """
    user = get_current_user_from_request(request)
    try:
        data = body.json()
        playlist = data.get("playlist")
        update_only = data.get("update_only") is True
    except Exception:
        playlist = None
    if not isinstance(playlist, dict):
        raise HTTPException(status_code=400, detail="Invalid playlist payload")

    share_code = str(playlist.get("share_code") or "").strip() or new_share_code()
    try:
        conn = get_db_connection()
        c = conn.cursor()
        c.execute("SELECT owner_id FROM shared_playlists WHERE share_code = ?", (share_code,))
        existing = c.fetchone()
        not_owner = bool(existing and existing[0] is not None and (not user or user["id"] != existing[0]))
        if update_only and (not existing or not_owner):
            conn.close()
            raise HTTPException(status_code=403 if existing else 404, detail="This shared playlist can't be updated")
        if not_owner:
            share_code = new_share_code()
        c.execute(
            """INSERT INTO shared_playlists
               (share_code, playlist_id, name, description, cover_url, songs, owner_id, owner_name)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?)
               ON CONFLICT(share_code) DO UPDATE SET
                   playlist_id = excluded.playlist_id, name = excluded.name,
                   description = excluded.description, cover_url = excluded.cover_url,
                   songs = excluded.songs, owner_id = excluded.owner_id, owner_name = excluded.owner_name""",
            (
                share_code,
                str(playlist.get("id") or share_code),
                str(playlist.get("name") or "Shared Playlist"),
                str(playlist.get("description") or ""),
                str(playlist.get("cover_url") or ""),
                json.dumps(playlist.get("songs") or []),
                user["id"] if user else None,
                (user.get("display_name") or user.get("username") or "") if user else ""
            )
        )
        conn.commit()
        conn.close()
        return {"success": True, "share_code": share_code}
    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"Failed to share playlist: {str(e)}")

@app.get("/api/playlist/shared/{share_code}")
def get_shared_playlist(share_code: str):
    """Fetches a shared playlist snapshot by share_code."""
    try:
        conn = get_db_connection()
        c = conn.cursor()
        c.execute(
            "SELECT playlist_id, name, description, cover_url, songs, owner_name FROM shared_playlists WHERE share_code = ?",
            (share_code.strip(),)
        )
        row = c.fetchone()
        if not row:
            # Older apps send the code in capitals, and people type it in any case.
            c.execute(
                "SELECT playlist_id, name, description, cover_url, songs, owner_name, share_code FROM shared_playlists WHERE UPPER(share_code) = ?",
                (share_code.strip().upper(),)
            )
            matches = c.fetchall()
            if len(matches) == 1:
                row = matches[0]
                share_code = row[6]
        conn.close()
        if not row:
            raise HTTPException(status_code=404, detail="Shared playlist not found")
        return {
            "success": True,
            "playlist": {
                "id": row[0] or share_code,
                "share_code": share_code,
                "name": row[1],
                "description": row[2] or "",
                "cover_url": row[3] or "",
                "songs": json.loads(row[4] or "[]"),
                "owner_name": row[5] or ""
            }
        }
    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"Failed to load shared playlist: {str(e)}")

@app.get("/api/online/artist/{artist_id}")
def online_artist_detail(artist_id: str):
    """Fetches artist details and top playable songs."""
    try:
        url = f"https://www.jiosaavn.com/api.php?__call=artist.getArtistPageDetails&artistId={artist_id}&n_song=30&n_album=10&_format=json&api_version=4&ctx=android"
        d = fetch_json_safe(url, timeout=8) or {}
        raw_songs = d.get("topSongs", {}).get("songs", []) if isinstance(d.get("topSongs"), dict) else []
        top_songs = [format_saavn_song(s) for s in raw_songs]
        albums = []
        raw_albums = d.get("topAlbums", {}).get("albums", []) if isinstance(d.get("topAlbums"), dict) else []
        for alb in raw_albums:
            albums.append({
                "id": str(alb.get("id", "")),
                "title": clean_html(alb.get("title", "")),
                "year": alb.get("year", ""),
                "cover_url": fix_cover_url(alb.get("image", ""))
            })
        return {
            "id": artist_id,
            "name": clean_html(d.get("name", "Artist")),
            "subtitle": clean_html(d.get("subtitle", "")),
            "cover_url": fix_cover_url(d.get("image", "")),
            "follower_count": d.get("follower_count", ""),
            "is_verified": d.get("isVerified", True),
            "top_songs": top_songs,
            "top_albums": albums
        }
    except Exception as e:
        print("Artist detail error:", e)
        return {"id": artist_id, "name": "Artist", "top_songs": [], "top_albums": []}

@app.get("/api/online/album/{album_id}")
def online_album_detail(album_id: str):
    """Fetches album details and complete tracklist with 320kbps streams."""
    try:
        url = f"https://www.jiosaavn.com/api.php?__call=content.getAlbumDetails&albumid={album_id}&_format=json&api_version=4&ctx=android"
        d = fetch_json_safe(url, timeout=8)
        if not d:
            raise HTTPException(status_code=502, detail="Music service is not responding")
        songs = [format_saavn_song(s) for s in d.get("list") or []]
        # For an unknown ID the service sends an untitled album holding one placeholder song.
        if not songs or not clean_html(d.get("title") or "").strip():
            raise HTTPException(status_code=404, detail="Album not found")
        return {
            "id": album_id,
            "title": clean_html(d.get("title", "Album")),
            "artist": clean_html(d.get("subtitle", "") or d.get("header_desc", "") or "Various Artists"),
            "year": d.get("year", ""),
            "cover_url": fix_cover_url(d.get("image", "")),
            "track_count": len(songs),
            "songs": songs
        }
    except HTTPException:
        raise
    except Exception as e:
        logger.warning(f"Album detail error: {e}")
        raise HTTPException(status_code=502, detail="Could not load album")

def _normalize_reco_title(title: str) -> str:
    """Normalizes song titles for deduplicating regional dubs/versions in recommendations."""
    t = (title or "").lower()
    t = re.sub(r'\([^)]*\)', '', t)
    t = re.sub(r'\s*-\s*(tamil|telugu|hindi|malayalam|kannada|english|audio|lyric|video).*$', '', t)
    return re.sub(r'\s+', ' ', t).strip()

# Used when a listener hasn't picked favourite artists yet, so a new Hindi user
# doesn't get a Tamil mix. Languages not listed fall back to language-only searches.
DEFAULT_ARTISTS_BY_LANGUAGE = {
    "tamil": ["Anirudh Ravichander", "A.R. Rahman", "Sid Sriram", "Ilaiyaraaja", "Yuvan Shankar Raja"],
    "hindi": ["Arijit Singh", "Pritam", "Shreya Ghoshal", "Vishal-Shekhar", "Jubin Nautiyal"],
    "telugu": ["Thaman S", "Devi Sri Prasad", "Sid Sriram", "M.M. Keeravani", "Anirudh Ravichander"],
    "malayalam": ["Sushin Shyam", "Vineeth Sreenivasan", "K.S. Chithra", "Hesham Abdul Wahab"],
    "kannada": ["Arjun Janya", "Vijay Prakash", "Sanjith Hegde", "V. Harikrishna"],
    "punjabi": ["Diljit Dosanjh", "AP Dhillon", "Karan Aujla", "Shubh"],
    "english": ["Ed Sheeran", "Taylor Swift", "The Weeknd", "Dua Lipa"],
}

def default_artists_for(language: str) -> List[str]:
    return list(DEFAULT_ARTISTS_BY_LANGUAGE.get((language or "").strip().lower(), []))

def parse_language_list(value: Any) -> List[str]:
    """Accepts ['Tamil', 'Hindi'] or 'tamil,hindi'; returns lowercase names, order kept."""
    items = value if isinstance(value, list) else str(value or "").split(",")
    out = []
    for item in items:
        name = str(item or "").strip().lower()
        if name and name not in out:
            out.append(name)
    return out

def prefer_languages(songs: List[dict], languages: List[str], min_keep: int) -> List[dict]:
    """Keeps only songs in the listener's languages when at least min_keep match;
    otherwise puts matching songs first and keeps the rest as filler."""
    wanted = {l.lower() for l in languages if l}
    if not wanted:
        return songs
    matched = [x for x in songs if (x.get("language") or "").lower() in wanted]
    if len(matched) >= min_keep:
        return matched
    return matched + [x for x in songs if (x.get("language") or "").lower() not in wanted]

def dedupe_song_versions(songs: List[dict]) -> List[dict]:
    """Drops repeats: same ID, or the same title sharing any artist with one already kept
    (e.g. 'Tu Mil Jaaye' vs 'Tu Mil Jaaye (Arabic Version)', or re-uploads that list
    the same artists in a different order)."""
    seen_ids = set()
    artists_by_title: Dict[str, List[set]] = {}
    out = []
    for x in songs:
        sid = x.get("id")
        if sid and sid in seen_ids:
            continue
        title_key = _normalize_reco_title(x.get("title", ""))
        artists = {a.strip().lower() for a in (x.get("artist") or "").split(",") if a.strip()}
        previous = artists_by_title.setdefault(title_key, [])
        if title_key and any(artists & other or (not artists and not other) for other in previous):
            continue
        previous.append(artists)
        if sid:
            seen_ids.add(sid)
        out.append(x)
    return out

def _resolve_raw_saavn_id(song_id: str, title: str = "", artist: str = "", pref_lang: str = "") -> str:
    """Strips saavn_ prefix and resolves non-Saavn IDs with language awareness."""
    raw = (song_id or "").strip()
    if raw.startswith("saavn_"):
        raw = raw[6:].strip()

    is_valid_saavn = bool(raw and not raw.startswith(("local_", "yt_")) and len(raw) <= 20 and " " not in raw)
    if is_valid_saavn:
        return raw

    q = f"{title} {artist}".strip()
    if not q:
        return ""
    try:
        s_url = f"https://www.jiosaavn.com/api.php?__call=search.getResults&q={urllib.parse.quote(q)}&_format=json&api_version=4&ctx=android&n=5"
        data = fetch_json_safe(s_url, timeout=6) or {}
        results = data.get("results", [])
        if results:
            target_l = (pref_lang or "").split(",")[0].strip().lower()
            if target_l:
                for r in results:
                    r_lang = (r.get("language") or "").lower()
                    if r_lang == target_l:
                        return r.get("id", "")
            return results[0].get("id", "")
    except Exception as e:
        print("Failed to resolve Saavn ID for reco:", e)
    return ""

@app.get("/api/online/recommendations")
def online_recommendations(song_id: str = "", title: str = "", artist: str = "", pref_lang: str = "", limit: int = 20):
    """
    Fetches algorithmic song recommendations for a given track via JioSaavn recommendation engine.
    Strips saavn_ prefix, resolves missing/local IDs with language preference, and deduplicates versions.
    """
    target_lang = (pref_lang or "").split(",")[0].strip().lower()
    limit = _clamp_limit(limit, 20, 50)
    # Cached so the app can warm it ~25s before a playlist ends and autoplay starts at once.
    cache_key = f"reco_{song_id}_{title.lower()}_{artist.lower()}_{target_lang}_{limit}"
    cached = RECO_LRU_CACHE.get(cache_key)
    if cached is not None:
        return copy.deepcopy(cached)  # callers add fields to songs; keep the cache clean

    resolved_id = _resolve_raw_saavn_id(song_id, title, artist, target_lang)

    formatted_recos = []
    seen_ids = {song_id, resolved_id, f"saavn_{resolved_id}"}
    seen_titles = set()
    if title:
        seen_titles.add(_normalize_reco_title(title))

    if resolved_id:
        try:
            reco_url = f"https://www.jiosaavn.com/api.php?__call=reco.getreco&pid={urllib.parse.quote(resolved_id)}&api_version=4&_format=json&ctx=android"
            reco_data = fetch_json_safe(reco_url, timeout=7) or {}
            raw_songs = []
            if isinstance(reco_data, dict):
                for k, v in reco_data.items():
                    if isinstance(v, list):
                        raw_songs.extend(v)
            elif isinstance(reco_data, list):
                raw_songs = reco_data

            lang_matched = []
            other_langs = []
            for s in raw_songs:
                f_song = format_saavn_song(s)
                fid = f_song.get("id")
                norm_t = _normalize_reco_title(f_song.get("title", ""))
                if not f_song.get("stream_url") or fid in seen_ids or (norm_t and norm_t in seen_titles):
                    continue
                seen_ids.add(fid)
                if norm_t:
                    seen_titles.add(norm_t)

                s_lang = (f_song.get("language") or "").lower()
                if target_lang and s_lang == target_lang:
                    lang_matched.append(f_song)
                elif not target_lang:
                    lang_matched.append(f_song)
                else:
                    other_langs.append(f_song)

            formatted_recos = (lang_matched + other_langs)[:limit]
        except Exception as e:
            print("reco.getreco fetch error:", e)

    # Fallback if fewer than 5 recommendations returned
    if len(formatted_recos) < 5:
        fallback_query = f"{artist.strip()} {target_lang}".strip() if artist.strip() else (f"{title.strip()} {target_lang}".strip() or "Latest Hits")
        try:
            fallback_songs = online_search(q=fallback_query, n=limit)
            for fs in fallback_songs:
                fid = fs.get("id")
                norm_t = _normalize_reco_title(fs.get("title", ""))
                if fid not in seen_ids and fs.get("stream_url") and (not norm_t or norm_t not in seen_titles):
                    seen_ids.add(fid)
                    if norm_t:
                        seen_titles.add(norm_t)
                    formatted_recos.append(fs)
                if len(formatted_recos) >= limit:
                    break
        except Exception as e:
            print("Recommendation fallback error:", e)

    payload = {
        "seed_id": song_id,
        "seed_title": title,
        "seed_artist": artist,
        "count": len(formatted_recos),
        "recommendations": formatted_recos
    }
    if formatted_recos:  # don't cache a failed upstream call
        RECO_LRU_CACHE.set(cache_key, copy.deepcopy(payload), ttl=1800)
    return payload

def fetch_saavn_recos_for_seed(song_id: str, title: str = "", artist: str = "", pref_lang: str = "") -> List[dict]:
    """Fetches recommendations for a single seed song from JioSaavn with clean raw ID resolution."""
    resolved_id = _resolve_raw_saavn_id(song_id, title, artist, pref_lang)
    if not resolved_id:
        return []
    try:
        reco_url = f"https://www.jiosaavn.com/api.php?__call=reco.getreco&pid={urllib.parse.quote(resolved_id)}&api_version=4&_format=json&ctx=android"
        reco_data = fetch_json_safe(reco_url, timeout=6) or {}
        raw_songs = []
        if isinstance(reco_data, dict):
            for k, v in reco_data.items():
                if isinstance(v, list):
                    raw_songs.extend(v)
        elif isinstance(reco_data, list):
            raw_songs = reco_data
        out = []
        for s in raw_songs:
            f = format_saavn_song(s)
            if f.get("stream_url"):
                f["seed_origin"] = title or resolved_id
                out.append(f)
        return out
    except Exception:
        return []

@app.api_route("/api/online/smart-recommendations", methods=["GET", "POST"])
def api_smart_recommendations(request: Request, raw: JsonBody = Depends(read_json_body)):
    """
    World-class AI/probabilistic music recommendation engine.
    - Multi-seed candidate aggregation (recent songs, liked songs, favorite artists).
    - Session skip blacklist filtering (instantly drops skipped artists).
    - Language-aware scoring & regional dub deduplication.
    - Anti-monopoly guardrails (maximum 2 songs per artist in any sequence).
    - Time-of-day & mood contextual awareness.
    - Exploration vs exploitation scoring (Bandit-inspired fresh discovery).
    """
    seed_ids = []
    seed_titles = []
    favorite_artists = []
    blocked_artists = []
    context = "general"
    cluster = ""
    limit = 25
    language = "tamil"
    affinities: Dict[str, float] = {}

    if request.method == "POST":
        try:
            body = raw.json()
            if isinstance(body, dict):
                seed_ids = body.get("seed_ids") or []
                seed_titles = body.get("seed_titles") or []
                favorite_artists = body.get("favorite_artists") or []
                blocked_artists = body.get("blocked_artists") or []
                context = body.get("context") or "general"
                cluster = body.get("cluster") or ""
                limit = _clamp_limit(body.get("limit"), 25, 100)
                language = (parse_language_list(body.get("preferred_languages")) or parse_language_list(body.get("language")) or ["tamil"])[0]
                affinities = parse_artist_affinities(body.get("artist_affinities"))
        except Exception:
            pass
    else:
        q_seeds = request.query_params.get("seed_ids", "")
        if q_seeds:
            seed_ids = [s.strip() for s in q_seeds.split(",") if s.strip()]
        q_favs = request.query_params.get("favorite_artists", "")
        if q_favs:
            favorite_artists = [a.strip() for a in q_favs.split(",") if a.strip()]
        q_blocked = request.query_params.get("blocked_artists", "")
        if q_blocked:
            blocked_artists = [b.strip() for b in q_blocked.split(",") if b.strip()]
        context = request.query_params.get("context", "general")
        cluster = request.query_params.get("cluster", "")
        limit = _clamp_limit(request.query_params.get("limit"), 25, 100)
        language = (parse_language_list(request.query_params.get("language")) or ["tamil"])[0]

    # Merge the logged-in user's JSON preference profile into every recommendation request.
    user = get_current_user_from_request(request)
    if user:
        try:
            preference_profile = load_user_preferences(user["id"])
            preference_languages = preference_profile.get("languages") or []
            preference_artists = preference_profile.get("artists") or []
            preference_moods = preference_profile.get("moods") or []

            if preference_languages:
                language = str(preference_languages[0])
            if preference_artists:
                favorite_artists = list(dict.fromkeys(
                    [str(a).strip() for a in favorite_artists if str(a).strip()]
                    + [str(a).strip() for a in preference_artists if str(a).strip()]
                ))
            if preference_moods and context == "general":
                first_mood = str(preference_moods[0]).lower()
                if "workout" in first_mood or "energy" in first_mood:
                    context = "workout"
                elif "party" in first_mood or "dance" in first_mood:
                    context = "evening"
                elif "focus" in first_mood or "study" in first_mood:
                    context = "chill"
                elif "chill" in first_mood or "lofi" in first_mood:
                    context = "chill"
                elif "sad" in first_mood or "emotional" in first_mood:
                    context = "night"
                elif "romance" in first_mood or "love" in first_mood:
                    context = "night"
        except Exception as e:
            logger.warning(f"Could not apply user preferences: {e}")

    target_lang = (language or "tamil").split(",")[0].strip().lower()
    # Artists the listener actually plays a lot count as favourites even if never followed.
    favorite_artists = merge_liked_artists([str(a) for a in favorite_artists if str(a).strip()], affinities)
    if not favorite_artists and not seed_ids:
        favorite_artists = default_artists_for(target_lang)
    blocked_set = {b.lower().strip() for b in blocked_artists if b.strip()}
    fav_set = {f.lower().strip() for f in favorite_artists if f.strip()}

    # Cache key includes seeds & titles; shorter 10m TTL keeps recommendations responsive to skips
    fav_k = ",".join(sorted(favorite_artists[:5]))
    blk_k = ",".join(sorted(blocked_artists))
    seeds_k = ",".join(sorted(seed_ids[:4])) or ",".join(sorted(seed_titles[:4]))
    reco_cache_key = f"smart_{cluster}_{context}_{target_lang}_{limit}_{fav_k}_{blk_k}_{seeds_k}_{affinity_cache_key(affinities)}"
    cached_reco = RECO_LRU_CACHE.get(reco_cache_key)
    if cached_reco is not None:
        return cached_reco

    candidate_pool = []
    seen_ids = set()
    seen_titles = set()

    # 1. Parallel fetch recommendations for up to 4 seed songs
    seeds_to_query = seed_ids[:4]
    if seeds_to_query:
        with ThreadPoolExecutor(max_workers=4) as executor:
            futures = []
            for i, sid in enumerate(seeds_to_query):
                stitle = seed_titles[i] if i < len(seed_titles) else ""
                futures.append(executor.submit(fetch_saavn_recos_for_seed, sid, stitle, "", target_lang))
            for f in futures:
                try:
                    recos = f.result()
                    for r in recos:
                        rid = r.get("id")
                        norm_t = _normalize_reco_title(r.get("title", ""))
                        if rid and rid not in seen_ids and (not norm_t or norm_t not in seen_titles):
                            seen_ids.add(rid)
                            if norm_t:
                                seen_titles.add(norm_t)
                            candidate_pool.append(r)
                except Exception:
                    pass

    # 2. Parallel fetch top tracks for top favorite artists if pool is small or cluster requested
    artists_to_query = favorite_artists[:3]
    if len(candidate_pool) < limit or cluster or not seeds_to_query:
        with ThreadPoolExecutor(max_workers=3) as executor:
            def search_artist_hits(art):
                q = f"{art} {target_lang} hits".strip()
                if cluster == "melodies":
                    q = f"{art} {target_lang} melodies".strip()
                elif cluster == "mass_energy":
                    q = f"{art} {target_lang} fast beat dance".strip()
                elif cluster == "classics":
                    q = f"{art} {target_lang} evergreen classics".strip()
                return online_search(q=q, n=12)

            art_futures = [executor.submit(search_artist_hits, a) for a in artists_to_query]
            for af in art_futures:
                try:
                    results = af.result() or []
                    for r in results:
                        rid = r.get("id")
                        norm_t = _normalize_reco_title(r.get("title", ""))
                        if rid and rid not in seen_ids and r.get("stream_url") and (not norm_t or norm_t not in seen_titles):
                            seen_ids.add(rid)
                            if norm_t:
                                seen_titles.add(norm_t)
                            r["artist_seed"] = True
                            candidate_pool.append(r)
                except Exception:
                    pass

    # 3. Contextual / Mood search if needed
    lang_name = target_lang.title() or "Tamil"
    context_queries = {
        "morning": [f"{lang_name} Morning Acoustic Hits", f"Fresh Morning {lang_name} Melodies"],
        "afternoon": [f"Lo-Fi Chill Focus Beats {lang_name}", f"Work Focus Instrumentals {lang_name}"],
        "evening": [f"Trending Dance Hits {lang_name}", f"Party Beats {lang_name}"],
        "night": [f"Late Night Melodies {lang_name}", f"Soulful Acoustic Night Songs {lang_name}"],
        "workout": [f"High Energy Workout {lang_name}", f"Fast Beat Gym Hits {lang_name}"],
        "chill": [f"Vibe and Chill {lang_name}", f"Soulful Melodies {lang_name}"]
    }
    if context in context_queries and len(candidate_pool) < limit * 2:
        try:
            cq = context_queries[context][0]
            context_results = online_search(q=cq, n=15)
            for cr in context_results:
                cid = cr.get("id")
                norm_t = _normalize_reco_title(cr.get("title", ""))
                if cid and cid not in seen_ids and cr.get("stream_url") and (not norm_t or norm_t not in seen_titles):
                    seen_ids.add(cid)
                    if norm_t:
                        seen_titles.add(norm_t)
                    cr["context_match"] = True
                    candidate_pool.append(cr)
        except Exception:
            pass

    # Stay in the listener's language when there are enough songs in it (a Telugu dub
    # as the seed otherwise fills a Tamil listener's mix with Telugu songs).
    min_in_lang = min(limit, 10)
    in_lang = sum(1 for x in candidate_pool if (x.get("language") or "").lower() == target_lang)
    if target_lang and in_lang < min_in_lang:
        try:
            for fb in online_search(q=f"Top Trending {lang_name} Hits", n=20):
                fid = fb.get("id")
                norm_t = _normalize_reco_title(fb.get("title", ""))
                if fid and fid not in seen_ids and fb.get("stream_url") and (not norm_t or norm_t not in seen_titles):
                    seen_ids.add(fid)
                    if norm_t:
                        seen_titles.add(norm_t)
                    candidate_pool.append(fb)
        except Exception as e:
            logger.warning(f"Language top-up search failed: {e}")
    candidate_pool = prefer_languages(candidate_pool, [target_lang], min_keep=min_in_lang)

    # Fallback backfill if candidate pool is still low
    if len(candidate_pool) < 10:
        try:
            fallback = online_search(q=f"Top Trending {lang_name} Hits", n=15)
            for fb in fallback:
                fid = fb.get("id")
                norm_t = _normalize_reco_title(fb.get("title", ""))
                if fid and fid not in seen_ids and fb.get("stream_url") and (not norm_t or norm_t not in seen_titles):
                    seen_ids.add(fid)
                    if norm_t:
                        seen_titles.add(norm_t)
                    candidate_pool.append(fb)
        except Exception:
            pass

    # 4. Probabilistic Scoring & Diversity Filtering (Anti-Monopoly Guardrail)
    scored_candidates = []
    artist_counts = {}

    import random
    context_keywords = {
        "night": ["melody", "soul", "chill", "night", "unplugged", "love", "feel", "acoustic"],
        "morning": ["morning", "acoustic", "fresh", "breeze", "light", "sun", "divine"],
        "evening": ["beat", "dance", "energy", "party", "mass", "vibe"],
        "workout": ["mass", "beat", "energy", "fast", "anthem", "rock"],
        "chill": ["chill", "vibe", "melody", "lofi", "acoustic", "peace"]
    }.get(context, [])

    for idx, song in enumerate(candidate_pool):
        artist_raw = (song.get("artist") or "").lower()
        title_raw = (song.get("title") or "").lower()
        song_lang = (song.get("language") or "").lower()

        # Hard Filter: Skipped / Blacklisted artist
        if any(b in artist_raw for b in blocked_set if len(b) >= 3):
            continue

        score = 100.0 - (idx * 1.5)

        # Language Affinity Scoring (+30 exact match, -35 wrong regional dub)
        if target_lang and song_lang:
            if song_lang == target_lang:
                score += 30.0
            else:
                score -= 35.0

        # Favorite Artist Boost (+25)
        has_fav = any(f in artist_raw for f in fav_set if len(f) >= 3)
        if has_fav:
            score += 25.0
            song["recommendation_reason"] = f"Top match by {song.get('artist', '').split(',')[0]}"
        elif song.get("seed_origin"):
            score += 15.0
            song["recommendation_reason"] = f"Similar to {song.get('seed_origin')}"
        elif song.get("context_match"):
            score += 12.0
            song["recommendation_reason"] = f"Curated for your {context} vibe"
        else:
            song["recommendation_reason"] = "Recommended for your taste"

        for kw in context_keywords:
            if kw in title_raw or kw in artist_raw:
                score += 15.0
                break

        # Listening behaviour: artists skipped early sink to the bottom; artists played
        # through or liked rise (capped, so variety still wins over one favourite).
        affinity = song_affinity(song, affinities)
        if affinity <= DISLIKED_AFFINITY:
            # Even a followed artist sinks if the listener skips them every time.
            score -= 40.0
        else:
            score += max(-10.0, min(20.0, affinity * 2))
            if affinity >= 6 and not has_fav:
                song["recommendation_reason"] = f"Because you keep playing {song.get('artist', '').split(',')[0]}"

        score += random.uniform(1.0, 6.0)
        song["_score"] = score
        scored_candidates.append(song)

    scored_candidates.sort(key=lambda s: s.get("_score", 0), reverse=True)

    # 5. Anti-Monopoly Guardrail: Maximum 2 songs per primary artist
    final_recommendations = []
    overflow_bucket = []
    disliked_bucket = []  # used only if nothing else is left

    for s in scored_candidates:
        if song_affinity(s, affinities) <= DISLIKED_AFFINITY:
            disliked_bucket.append(s)
            continue
        primary_artist = (s.get("artist") or "").lower().split(",")[0].strip()
        count = artist_counts.get(primary_artist, 0)
        if count < 2:
            artist_counts[primary_artist] = count + 1
            final_recommendations.append(s)
        else:
            overflow_bucket.append(s)

        if len(final_recommendations) >= limit:
            break

    for bucket in (overflow_bucket, disliked_bucket):
        for s in bucket:
            if len(final_recommendations) >= limit:
                break
            final_recommendations.append(s)

    for r in final_recommendations:
        r.pop("_score", None)

    res_payload = {
        "context": context,
        "cluster": cluster,
        "count": len(final_recommendations),
        "recommendations": final_recommendations
    }
    RECO_LRU_CACHE.set(reco_cache_key, res_payload, ttl=600)
    return res_payload

@app.get("/api/online/search")
def online_search(q: str = "", n: int = 25, type: str = "songs"):
    """Searches millions of Indian songs via JioSaavn engine with in-memory LRU caching."""
    if type == "all":
        return online_search_all(q, n)
    query = q.strip()
    if not query:
        return []

    cache_key = f"search_{type}_{n}_{query.lower()}"
    cached = SEARCH_LRU_CACHE.get(cache_key)
    if cached is not None:
        # Hand out copies: callers (recommendations) add fields like
        # recommendation_reason, which must not leak into the cache or other features.
        return [dict(song) for song in cached]

    try:
        url = f"https://www.jiosaavn.com/api.php?__call=search.getResults&q={urllib.parse.quote(query)}&_format=json&api_version=4&ctx=android&n={n}&p=1"
        data = fetch_json_safe(url, timeout=7) or {}
        results = data.get("results", [])
        formatted = [format_saavn_song(item) for item in results]
        if formatted:
            SEARCH_LRU_CACHE.set(cache_key, formatted, ttl=7200)
        return [dict(song) for song in formatted]
    except Exception as e:
        print("Online search error:", e)
        return []

# ---- Listening-behaviour signals ("taste affinities") ----
# The app keeps a score per artist: -2 for a skip in the first 15 seconds, +1 after 30
# seconds of listening, +3 for a like, -2 for an unlike, -10 for a block (range -10..30).
DISLIKED_AFFINITY = -4      # e.g. skipped twice early: stop recommending
LIKED_AFFINITY = 3          # e.g. liked once, or listened to several times
MAX_AFFINITY_ARTISTS = 40

def parse_artist_affinities(raw: Any) -> Dict[str, float]:
    """Cleans {"Artist": score} from the client; keeps the strongest signals only."""
    if not isinstance(raw, dict):
        return {}
    cleaned: Dict[str, float] = {}
    for name, value in list(raw.items())[:300]:
        key = str(name).strip().lower()
        try:
            score = float(value)
        except (TypeError, ValueError):
            continue
        if len(key) >= 2 and score == score:  # skip NaN
            cleaned[key] = max(-10.0, min(30.0, score))
    strongest = sorted(cleaned.items(), key=lambda kv: -abs(kv[1]))[:MAX_AFFINITY_ARTISTS]
    return dict(strongest)

def song_affinity(song: dict, affinities: Dict[str, float]) -> float:
    if not affinities:
        return 0.0
    primary = (song.get("artist") or "").lower().split(",")[0].strip()
    return affinities.get(primary, 0.0)

def liked_artists_from(affinities: Dict[str, float], count: int) -> List[str]:
    liked = [name for name, score in sorted(affinities.items(), key=lambda kv: -kv[1]) if score >= LIKED_AFFINITY]
    return [name.title() for name in liked[:count]]

def drop_disliked(songs: List[dict], affinities: Dict[str, float], min_keep: int) -> List[dict]:
    """Removes artists the listener keeps skipping, unless that would leave too few songs."""
    if not affinities:
        return songs
    kept = [s for s in songs if song_affinity(s, affinities) > DISLIKED_AFFINITY]
    if len(kept) < min_keep:
        kept_ids = {id(s) for s in kept}
        kept += [s for s in songs if id(s) not in kept_ids][:min_keep - len(kept)]
    return kept

def merge_liked_artists(favorites: List[str], affinities: Dict[str, float], extra: int = 2) -> List[str]:
    """Followed artists first, then up to `extra` artists the listener actually plays a lot."""
    seen = {f.lower() for f in favorites}
    liked = [a for a in liked_artists_from(affinities, extra + len(seen)) if a.lower() not in seen][:extra]
    return favorites[:3] + liked + favorites[3:]

def affinity_cache_key(affinities: Dict[str, float]) -> str:
    if not affinities:
        return "-"
    raw = ",".join(f"{k}:{round(v)}" for k, v in sorted(affinities.items()))
    return hashlib.md5(raw.encode()).hexdigest()[:10]

async def _read_mix_request(request: Request) -> Dict[str, Any]:
    """Shared request parsing for Discover Weekly and Release Radar (POST body or GET query)."""
    if request.method == "POST":
        try:
            body = await request.json()
        except Exception:
            body = {}
        body = body if isinstance(body, dict) else {}
        languages = parse_language_list(body.get("preferred_languages")) or parse_language_list(body.get("language"))
        return {
            "favorite_artists": [str(a).strip() for a in (body.get("favorite_artists") or []) if str(a).strip()],
            "blocked_artists": [str(b).strip() for b in (body.get("blocked_artists") or []) if str(b).strip()],
            "played_ids": [str(x) for x in (body.get("played_song_ids") or body.get("played_ids") or [])],
            "languages": languages or ["tamil"],
            "limit": body.get("limit"),
            "affinities": parse_artist_affinities(body.get("artist_affinities")),
        }
    q = request.query_params
    split = lambda v: [x.strip() for x in (v or "").split(",") if x.strip()]
    return {
        "favorite_artists": split(q.get("favorite_artists")),
        "blocked_artists": split(q.get("blocked_artists")),
        "played_ids": split(q.get("played_ids") or q.get("played_song_ids")),
        "languages": parse_language_list(q.get("language")) or ["tamil"],
        "limit": q.get("limit"),
        "affinities": {},
    }

def _clamp_limit(value: Any, default: int, maximum: int = 50) -> int:
    try:
        return max(1, min(int(value), maximum))
    except (TypeError, ValueError):
        return default

def _not_blocked(song: dict, blocked_set: set) -> bool:
    artist_raw = (song.get("artist") or "").lower()
    return not any(b in artist_raw for b in blocked_set if len(b) >= 3)

def _gather_searches(queries: List[str], per_query: int, exclude_ids: set, blocked_set: set) -> List[dict]:
    """Runs searches in parallel and returns playable, unblocked songs, in query order."""
    pool, seen = [], set(exclude_ids)
    with ThreadPoolExecutor(max_workers=4) as executor:
        futures = [executor.submit(online_search, q, per_query) for q in queries]
        for f in futures:
            try:
                for song in f.result() or []:
                    sid = song.get("id")
                    if sid and sid not in seen and song.get("stream_url") and _not_blocked(song, blocked_set):
                        seen.add(sid)
                        pool.append(song)
            except Exception as e:
                logger.warning(f"Mix search failed: {e}")
    return pool

@app.api_route("/api/online/discover-weekly", methods=["GET", "POST"])
async def api_discover_weekly(request: Request):
    """
    Personalized Discover Weekly mix (up to 30 tracks by default).
    - Songs from favourite artists and fresh picks in the listener's languages.
    - Excludes songs already played and blocked artists; at most 2 songs per artist.
    - The order is fixed for the calendar week, so it really changes on Mondays.
    """
    req = await _read_mix_request(request)
    languages = req["languages"]
    language = languages[0]
    lang_title = language.title()
    limit = _clamp_limit(req["limit"], 30)
    affinities = req["affinities"]
    favorite_artists = merge_liked_artists(req["favorite_artists"], affinities) or default_artists_for(language)
    blocked_set = {b.lower() for b in req["blocked_artists"]}
    played_set = set(req["played_ids"])

    iso_year, iso_week, _ = datetime.now().isocalendar()
    week_key = f"{iso_year}-W{iso_week:02d}"
    played_hash = hashlib.md5(",".join(sorted(played_set)).encode()).hexdigest()[:10]
    fav_key = ",".join(sorted(favorite_artists[:5]))
    dw_cache_key = f"dw_{week_key}_{','.join(languages)}_{limit}_{fav_key}_{','.join(sorted(blocked_set))}_{played_hash}_{affinity_cache_key(affinities)}"
    cached_dw = RECO_LRU_CACHE.get(dw_cache_key)
    if cached_dw is not None:
        return cached_dw

    queries = [
        f"{lang_title} Indie Discoveries",
        f"Fresh {lang_title} Melodies",
        f"{lang_title} Acoustic Gems",
        f"{lang_title} Romantic Hits",
        f"{lang_title} Hit Songs",
    ]
    queries += [f"{fa} {lang_title} songs" for fa in favorite_artists[:5]]
    candidate_pool = _gather_searches(queries, 15, played_set, blocked_set)
    if len(candidate_pool) < limit:
        candidate_pool += _gather_searches([f"{lang_title} Trending New Songs"], 20,
                                           played_set | {c["id"] for c in candidate_pool}, blocked_set)

    candidate_pool = dedupe_song_versions(candidate_pool)
    candidate_pool = prefer_languages(candidate_pool, languages, min_keep=min(limit, 15))
    candidate_pool = drop_disliked(candidate_pool, affinities, min_keep=5)

    # Same shuffle all week for the same listener; a new week gives a new mix.
    import random
    candidate_pool.sort(key=lambda x: x.get("id") or "")
    random.Random(f"{week_key}|{fav_key}|{language}").shuffle(candidate_pool)

    final_tracks, artist_counts = [], {}
    for song in candidate_pool:
        primary_artist = (song.get("artist") or "").lower().split(",")[0].strip()
        if artist_counts.get(primary_artist, 0) < 2:
            artist_counts[primary_artist] = artist_counts.get(primary_artist, 0) + 1
            song["recommendation_reason"] = "Deep cut discovery for your taste"
            final_tracks.append(song)
        if len(final_tracks) >= limit:
            break

    dw_payload = {
        "title": "Discover Weekly",
        "subtitle": "Your weekly mixtape of fresh music. Updated every Monday.",
        "cover_url": "https://images.unsplash.com/photo-1518609878373-06d740f60d8b?w=500&auto=format&fit=crop&q=80",
        "week": week_key,
        "count": len(final_tracks),
        "tracks": final_tracks
    }
    RECO_LRU_CACHE.set(dw_cache_key, dw_payload, ttl=7200)
    return dw_payload

@app.api_route("/api/online/release-radar", methods=["GET", "POST"])
async def api_release_radar(request: Request):
    """
    Release Radar: recent singles and new tracks from favourite artists, in the listener's languages.
    """
    req = await _read_mix_request(request)
    languages = req["languages"]
    language = languages[0]
    lang_title = language.title()
    limit = _clamp_limit(req["limit"], 25)
    affinities = req["affinities"]
    favorite_artists = merge_liked_artists(req["favorite_artists"], affinities) or default_artists_for(language)
    blocked_set = {b.lower() for b in req["blocked_artists"]}
    year = datetime.now().year

    rr_cache_key = f"rr_{year}_{','.join(languages)}_{limit}_{','.join(sorted(favorite_artists[:5]))}_{','.join(sorted(blocked_set))}_{affinity_cache_key(affinities)}"
    cached_rr = RECO_LRU_CACHE.get(rr_cache_key)
    if cached_rr is not None:
        return cached_rr

    queries = [f"Latest {lang_title} Hits {year}", f"New {lang_title} Singles {year}"]
    for fa in favorite_artists[:4]:
        queries += [f"{fa} latest single {year}", f"{fa} new song"]
    candidate_pool = _gather_searches(queries, 10, set(), blocked_set)

    # Searching for the year also matches songs that are *titled* e.g. "2026".
    candidate_pool = [x for x in candidate_pool if not re.fullmatch(r"\d{4}", _normalize_reco_title(x.get("title", "")))]
    candidate_pool = dedupe_song_versions(candidate_pool)
    candidate_pool = prefer_languages(candidate_pool, languages, min_keep=min(limit, 10))
    candidate_pool = drop_disliked(candidate_pool, affinities, min_keep=5)

    def _year_of(song: dict) -> int:
        try:
            return int(str(song.get("year") or "0")[:4])
        except ValueError:
            return 0
    # Newer releases first; Python's sort is stable, so search relevance breaks ties.
    candidate_pool.sort(key=lambda x: 0 if _year_of(x) >= year - 1 else 1)

    final_tracks = candidate_pool[:limit]
    for song in final_tracks:
        song["recommendation_reason"] = f"New release by {song.get('artist', '').split(',')[0]}"

    rr_payload = {
        "title": "Release Radar",
        "subtitle": "Catch all the latest music from artists you follow. Updated every Friday.",
        "cover_url": "https://images.unsplash.com/photo-1511671782779-c97d3d27a1d4?w=500&auto=format&fit=crop&q=80",
        "count": len(final_tracks),
        "tracks": final_tracks
    }
    RECO_LRU_CACHE.set(rr_cache_key, rr_payload, ttl=7200)
    return rr_payload

@app.get("/api/cache/stats")
async def api_cache_stats():
    """Returns real-time performance statistics for server LRU caches."""
    return {
        "status": "ok",
        "search_cache": SEARCH_LRU_CACHE.stats(),
        "recommendation_cache": RECO_LRU_CACHE.stats(),
        "server_time": time.time()
    }

def require_admin(request: Request):
    """Allows the call with a matching MUSIQORA_ADMIN_TOKEN header, or from the server machine itself."""
    admin_token = os.environ.get("MUSIQORA_ADMIN_TOKEN", "")
    presented = request.headers.get("x-admin-token", "")
    if admin_token and presented and hmac.compare_digest(admin_token, presented):
        return
    client_host = request.client.host if request.client else ""
    forwarded = request.headers.get("x-forwarded-for")
    if not forwarded and client_host in ("127.0.0.1", "::1", "localhost"):
        return
    raise HTTPException(status_code=403, detail="Admin access required")

@app.post("/api/cache/clear")
async def api_cache_clear(request: Request):
    """Clears all in-memory LRU search and recommendation caches."""
    require_admin(request)
    # cache.clear() takes the cache's own (non-reentrant) lock, so it must not be
    # called while already holding it: that deadlocked this endpoint before.
    for cache in (SEARCH_LRU_CACHE, RECO_LRU_CACHE):
        cache.clear()
        with cache.lock:
            cache.hits = 0
            cache.misses = 0
    return {"status": "ok", "message": "Server caches cleared"}

# Last good responses, served when JioSaavn or lrclib is briefly unreachable so
# the home screen and playlists never come back empty.
_LAST_GOOD_RESPONSES: Dict[str, object] = {}
_LAST_GOOD_MAX = 300


_IN_FLIGHT: Dict[str, Future] = {}
_IN_FLIGHT_LOCK = threading.Lock()

def _cached_call(key: str, ttl: int, fetch, is_good):
    """Serves from SEARCH_LRU_CACHE; on a miss calls fetch(). A good result is cached
    and remembered; a bad one (empty/failed) falls back to the last good copy."""
    cached = SEARCH_LRU_CACHE.get(key)
    if cached is not None:
        return copy.deepcopy(cached)
    with _IN_FLIGHT_LOCK:
        shared = _IN_FLIGHT.get(key)
        leader = shared is None
        if leader:
            shared = _IN_FLIGHT[key] = Future()
    if not leader:
        # Someone is already fetching exactly this: wait for their answer
        try:
            return copy.deepcopy(shared.result(timeout=20))
        except Exception:
            return copy.deepcopy(_LAST_GOOD_RESPONSES.get(key)) or fetch()
    try:
        result = _fetch_and_remember(key, ttl, fetch, is_good)
        shared.set_result(copy.deepcopy(result))
        return result
    except BaseException as e:
        shared.set_exception(e)
        raise
    finally:
        with _IN_FLIGHT_LOCK:
            _IN_FLIGHT.pop(key, None)


def _fetch_and_remember(key: str, ttl: int, fetch, is_good):
    result = fetch()
    if is_good(result):
        SEARCH_LRU_CACHE.set(key, copy.deepcopy(result), ttl=ttl)
        if len(_LAST_GOOD_RESPONSES) >= _LAST_GOOD_MAX and key not in _LAST_GOOD_RESPONSES:
            _LAST_GOOD_RESPONSES.pop(next(iter(_LAST_GOOD_RESPONSES)))
        _LAST_GOOD_RESPONSES[key] = copy.deepcopy(result)
        return result
    stale = _LAST_GOOD_RESPONSES.get(key)
    return copy.deepcopy(stale) if stale is not None else result


@app.get("/api/online/featured")
def online_featured(languages: str = "tamil,hindi,english,telugu"):
    """Trending playlists, cached for 30 minutes."""
    languages = (languages or "").strip()[:120]
    return _cached_call(f"featured_{languages.lower()}", 1800,
                        lambda: _fetch_online_featured(languages), lambda r: bool(r))


def _fetch_online_featured(languages: str = "tamil,hindi,english,telugu"):
    """Fetches trending playlists and top charts across Indian languages."""
    try:
        url = f"https://www.jiosaavn.com/api.php?__call=content.getFeaturedPlaylists&languages={urllib.parse.quote(languages)}&_format=json&api_version=4&ctx=android&n=20"
        req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"})
        with urllib.request.urlopen(req, timeout=7) as resp:
            data = json.loads(resp.read().decode("utf-8"))
            playlists = []
            for item in data:
                playlists.append({
                    "id": item.get("id"),
                    "title": clean_html(item.get("title")),
                    "subtitle": clean_html(item.get("subtitle")),
                    "cover_url": fix_cover_url(item.get("image")),
                    "track_count": int(item.get("more_info", {}).get("song_count", 25)),
                    "language": item.get("more_info", {}).get("language", "")
                })
            return playlists
    except Exception as e:
        print("Featured playlists error:", e)
        return []

BROWSE_SECTIONS = {"charts": "content.getCharts", "new_releases": "content.getAlbums"}
SUPPORTED_BROWSE_LANGUAGES = {"tamil", "hindi", "english", "telugu", "malayalam", "kannada", "punjabi",
                              "bengali", "marathi", "gujarati", "bhojpuri", "haryanvi", "rajasthani", "odia", "assamese"}


def _browse_languages(languages: str) -> str:
    langs = [l.strip().lower() for l in (languages or "").split(",")]
    langs = [l for l in langs if l in SUPPORTED_BROWSE_LANGUAGES][:4]
    return ",".join(langs) or "tamil,hindi,english"


def _format_browse_item(item: dict) -> Optional[dict]:
    if not isinstance(item, dict) or not item.get("id"):
        return None
    kind = (item.get("type") or "").lower()
    if kind not in ("playlist", "album", "song"):
        return None
    more = item.get("more_info") or {}
    count = _safe_int(more.get("song_count") or item.get("list_count") or 0)
    subtitle = clean_html(item.get("subtitle") or "")
    if not subtitle:
        subtitle = {"album": "Album", "playlist": "Playlist", "song": "Single"}[kind]
        if item.get("year"):
            subtitle += f" · {item['year']}"
    return {
        "id": str(item["id"]),
        "type": kind,
        "title": clean_html(item.get("title") or ""),
        "subtitle": subtitle,
        "cover_url": fix_cover_url(item.get("image") or ""),
        "track_count": count,
        "language": item.get("language") or more.get("language") or "",
    }


def _fetch_browse_section(section: str, languages: str) -> list:
    call = BROWSE_SECTIONS[section]
    url = f"https://www.jiosaavn.com/api.php?__call={call}&_format=json&api_version=4&ctx=web6dot0&n=20&p=1"
    # JioSaavn picks the chart/new-release languages from the "L" cookie.
    req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0", "Cookie": f"L={urllib.parse.quote(languages)}"})
    try:
        with urllib.request.urlopen(req, timeout=7) as resp:
            data = json.loads(resp.read().decode("utf-8"))
    except Exception as exc:
        logger.warning(f"Browse section {section} failed: {exc}")
        return []
    items = data if isinstance(data, list) else (data.get("data") or [])
    out, seen = [], set()
    for raw in items:
        item = _format_browse_item(raw)
        if item and item["title"] and item["id"] not in seen:
            seen.add(item["id"])
            out.append(item)
    return out


@app.get("/api/online/browse")
def online_browse(section: str = "charts", languages: str = "tamil,hindi,english"):
    """Real home-screen content in the user's languages: charts (playlists) or
    new_releases (albums and singles). Cached for 30 minutes."""
    if section not in BROWSE_SECTIONS:
        raise HTTPException(status_code=400, detail="Unknown section")
    langs = _browse_languages(languages)
    return _cached_call(f"browse_{section}_{langs}", 1800,
                        lambda: _fetch_browse_section(section, langs), lambda r: bool(r))


def _norm_artist_name(name: str) -> str:
    return re.sub(r"[^a-z0-9]", "", (name or "").lower())


def _fetch_artist_image(name: str) -> dict:
    url = (f"https://www.jiosaavn.com/api.php?__call=search.getArtistResults&q={urllib.parse.quote(name)}"
           f"&_format=json&api_version=4&ctx=web6dot0&n=5&p=1")
    data = fetch_json_safe(url, timeout=6) or {}
    want = _norm_artist_name(name)
    for r in data.get("results") or []:
        got = _norm_artist_name(r.get("name") or r.get("title") or "")
        image = r.get("image") or ""
        if got and got == want and image and "default" not in image.lower():
            return {"name": r.get("name") or name, "image": fix_cover_url(image)}
    return {"name": name, "image": ""}


@app.get("/api/online/artist-image")
def online_artist_image(name: str = ""):
    """Current photo of an artist (exact name match only), cached for a week."""
    name = (name or "").strip()[:80]
    if len(_norm_artist_name(name)) < 2:
        return {"name": name, "image": ""}
    return _cached_call(f"artist_img_{_norm_artist_name(name)}", 7 * 86400,
                        lambda: _fetch_artist_image(name), lambda r: bool(r and r.get("image")))


@app.get("/api/online/playlist/{list_id}")
def online_playlist_detail(list_id: str):
    """Songs of an online playlist, cached for 30 minutes."""
    if not re.fullmatch(r"[A-Za-z0-9_.-]{1,64}", list_id or ""):
        return {"id": list_id, "title": "Playlist", "songs": []}
    return _cached_call(f"playlist_{list_id}", 1800, lambda: _fetch_online_playlist_detail(list_id),
                        lambda r: bool(r and r.get("songs")))


def _fetch_online_playlist_detail(list_id: str):
    """Fetches all songs inside an online playlist with direct 320kbps streams."""
    try:
        url = f"https://www.jiosaavn.com/api.php?__call=playlist.getDetails&listid={list_id}&_format=json&api_version=4&ctx=android"
        req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"})
        with urllib.request.urlopen(req, timeout=8) as resp:
            data = json.loads(resp.read().decode("utf-8"))
            songs = []
            for item in data.get("list", []):
                songs.append(format_saavn_song(item))
            return {
                "id": list_id,
                "title": clean_html(data.get("title", "Playlist")),
                "subtitle": clean_html(data.get("subtitle", "")),
                "cover_url": fix_cover_url(data.get("image")),
                "track_count": len(songs),
                "songs": songs
            }
    except Exception as e:
        print("Playlist detail error:", e)
        return {"id": list_id, "title": "Playlist", "songs": []}

@app.get("/api/online/lyrics")
def online_lyrics(track: str = "", artist: str = ""):
    """Lyrics, cached for a day (they don't change)."""
    if not track:
        return {"synced": False, "lines": []}
    key = f"lyrics_{track.strip().lower()[:150]}_{artist.strip().lower()[:100]}"
    return _cached_call(key, 86400, lambda: _fetch_online_lyrics(track, artist),
                        lambda r: bool(r and (r.get("lines") or r.get("plain") or r.get("lyrics"))))


def _fetch_online_lyrics(track: str = "", artist: str = ""):
    """Fetches synchronized live karaoke lyrics from LRCLIB."""
    if not track:
        return {"synced": False, "lines": []}
    try:
        query = f"{track} {artist}".strip()
        url = f"https://lrclib.net/api/search?q={urllib.parse.quote(query)}"
        req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"})
        with urllib.request.urlopen(req, timeout=5) as resp:
            data = json.loads(resp.read().decode("utf-8"))
            if data and isinstance(data, list):
                for item in data:
                    synced = item.get("syncedLyrics")
                    if synced:
                        lines = []
                        for line in synced.split("\n"):
                            line = line.strip()
                            if line.startswith("[") and "]" in line:
                                time_part, text = line[1:].split("]", 1)
                                try:
                                    t_min, t_sec = time_part.split(":")
                                    sec = float(t_min) * 60 + float(t_sec)
                                    lines.append({"time": sec, "text": text.strip()})
                                except Exception:
                                    pass
                        if lines:
                            return {"synced": True, "lines": lines}
                    # Plain lyrics fallback
                    plain = item.get("plainLyrics")
                    if plain:
                        return {"synced": False, "plain": plain}
        return {"synced": False, "lines": []}
    except Exception as e:
        return {"synced": False, "lines": []}

def normalize_music_str(s: str) -> str:
    s = (s or "").lower()
    s = s.replace("th", "d").replace("sh", "s").replace("aa", "a").replace("ee", "i").replace("oo", "u")
    return re.sub(r'[^a-z0-9 ]', '', s).strip()

def clean_album_name(album: str) -> str:
    """Strips soundtrack and edition noise from album/movie names."""
    if not album:
        return ""
    alb = album.strip()
    alb = re.sub(r'\(Original Motion Picture Soundtrack\)', '', alb, flags=re.I)
    alb = re.sub(r'\(Original Score\)', '', alb, flags=re.I)
    alb = re.sub(r'\(From [^)]+\)', '', alb, flags=re.I)
    alb = re.sub(r'-\s*(Single|EP|OST|Soundtrack|Remaster(ed)?(\s*\d+)?)', '', alb, flags=re.I)
    alb = re.sub(r'\[.*?\]|\(.*?\)', '', alb)
    return alb.strip()

# ================= SONG LANGUAGE & MULTI-DETAIL VERIFICATION ENGINE =================

LANG_KEYWORDS = {
    'tamil': ['tamil', 'thamizh', 'kollywood', 'intl-ta'],
    'telugu': ['telugu', 'tollywood', 'intl-te'],
    'hindi': ['hindi', 'bollywood', 'intl-hi'],
    'malayalam': ['malayalam', 'mollywood', 'intl-ml'],
    'kannada': ['kannada', 'sandalwood', 'intl-kn'],
    'punjabi': ['punjabi', 'intl-pa'],
    'english': ['english', 'intl-en'],
    'bengali': ['bengali', 'bangla', 'intl-bn'],
    'marathi': ['marathi', 'intl-mr'],
    'gujarati': ['gujarati', 'intl-gu'],
    'bhojpuri': ['bhojpuri'],
    'korean': ['korean', 'k-pop', 'kpop'],
    'japanese': ['japanese', 'j-pop', 'jpop', 'anime'],
    'spanish': ['spanish', 'espanol', 'latin']
}

LANG_SCRIPTS = [
    (re.compile(r'[஀-௿]'), 'tamil'),
    (re.compile(r'[ఀ-౿]'), 'telugu'),
    (re.compile(r'[ഀ-ൿ]'), 'malayalam'),
    (re.compile(r'[ಀ-೿]'), 'kannada'),
    (re.compile(r'[਀-੿]'), 'punjabi'),
    (re.compile(r'[ঀ-৿]'), 'bengali'),
    (re.compile(r'[ऀ-ॿ]'), 'hindi'),
    (re.compile(r'[가-힯]'), 'korean'),
    (re.compile(r'[぀-ヿ一-鿿]'), 'japanese'),
]

KNOWN_ARTIST_LANGUAGES = {
    # Tamil
    'anirudh': 'tamil', 'anirudh ravichander': 'tamil', 'yuvan': 'tamil',
    'yuvan shankar raja': 'tamil', 'santhosh narayanan': 'tamil', 'harris jayaraj': 'tamil',
    'd. imman': 'tamil', 'd imman': 'tamil', 'ilaiyaraaja': 'tamil', 'ilayaraja': 'tamil',
    'g.v. prakash': 'tamil', 'gv prakash': 'tamil', 'vijay antony': 'tamil', 'deva': 'tamil',
    'hiphop tamizha': 'tamil', 'sean roldan': 'tamil', 'pradeep kumar': 'tamil',
    'sid sriram': 'tamil', 's. p. balasubrahmanyam': 'tamil', 'spb': 'tamil',
    'dhanush': 'tamil', 'vijay': 'tamil', 'silambarasan': 'tamil', 'sivakarthikeyan': 'tamil',
    # Hindi
    'arijit singh': 'hindi', 'pritam': 'hindi', 'shreya ghoshal': 'hindi',
    'neha kakkar': 'hindi', 'atif aslam': 'hindi', 'vishal-shekhar': 'hindi',
    'vishal mishra': 'hindi', 'badshah': 'hindi', 'kumar sanu': 'hindi',
    'alka yagnik': 'hindi', 'udit narayan': 'hindi', 'sonu nigam': 'hindi',
    'jubin nautiyal': 'hindi', 'sachin-jigar': 'hindi', 'darshan raval': 'hindi',
    'armaan malik': 'hindi', 'kk': 'hindi', 'mohit chauhan': 'hindi', 'sunidhi chauhan': 'hindi',
    # Telugu
    'devi sri prasad': 'telugu', 'dsp': 'telugu', 'thaman s': 'telugu',
    's. thaman': 'telugu', 'm.m. keeravaani': 'telugu', 'keeravani': 'telugu',
    'ram miriyala': 'telugu', 'anurag kulkarni': 'telugu', 'rahul sipligunj': 'telugu',
    'kaala bhairava': 'telugu', 'mangli': 'telugu', 'mickey j meyer': 'telugu',
    # Malayalam
    'sushin shyam': 'malayalam', 'hesham abdul wahab': 'malayalam',
    'deepak dev': 'malayalam', 'jakes bejoy': 'malayalam', 'k.j. yesudas': 'malayalam',
    'yesudas': 'malayalam', 'shaan rahman': 'malayalam', 'gopi sundar': 'malayalam',
    # Punjabi
    'diljit dosanjh': 'punjabi', 'sidhu moose wala': 'punjabi', 'karan aujla': 'punjabi',
    'ap dhillon': 'punjabi', 'guru randhawa': 'punjabi', 'hardy sandhu': 'punjabi',
    'ammy virk': 'punjabi', 'shubh': 'punjabi', 'b praak': 'punjabi',
    # English
    'taylor swift': 'english', 'the weeknd': 'english', 'drake': 'english',
    'ed sheeran': 'english', 'billie eilish': 'english', 'ariana grande': 'english',
    'coldplay': 'english', 'dua lipa': 'english', 'post malone': 'english',
    'bruno mars': 'english', 'eminem': 'english', 'justin bieber': 'english',
    'adele': 'english', 'rihanna': 'english', 'kendrick lamar': 'english'
}

MULTILINGUAL_SOUNDTRACK_SONGS = {
    'arabic kuthu': 'tamil',
    'halamithi habibo': 'tamil',
    'kesariya': 'hindi',
    'kumkumala': 'telugu',
    'theethiriyaai': 'tamil',
    'naatu naatu': 'telugu',
    'naacho naacho': 'hindi',
    'naattu koothu': 'tamil',
    'oo antava': 'telugu',
    'oo solriya': 'tamil',
    'oo bolega': 'hindi',
    'chaleya': 'hindi',
    'hayyoda': 'tamil',
    'chalona': 'telugu',
    'kaavaalaa': 'tamil',
    'kaavalayya': 'telugu',
    'dheera dheera': 'telugu',
    'srivalli': 'telugu',
    'saami saami': 'telugu',
    'ey bidda': 'telugu',
    'chuttamalle': 'telugu',
    'fear song': 'telugu',
    'badass': 'tamil',
    'leo dass': 'tamil',
    'lokiverse': 'tamil',
    'hukum': 'tamil',
    'jailer': 'tamil',
    'manasilayo': 'tamil',
    'hunter vantaar': 'tamil',
    'tauba tauba': 'hindi',
    'aayi nai': 'hindi'
}

def is_instrumental_track(title: str = "", album: str = "") -> bool:
    """Returns True when title/album explicitly indicates instrumental/BGM/karaoke audio."""
    text = f"{title} {album}".lower()
    return bool(re.search(r'\b(instrumental|karaoke|backing version|bgm|background score|original score|minus one|lofi beat)\b', text))

def _extract_explicit_langs_from_text(text: str) -> List[str]:
    """Extracts distinct explicit language tags from track/album text (excluding artist/playlist names)."""
    if not text:
        return []
    low = text.lower()
    found = []
    for lang, keywords in LANG_KEYWORDS.items():
        for kw in keywords:
            if re.search(r'(?:\b|_|-)' + re.escape(kw) + r'(?:\b|_|-)', low):
                if lang not in found:
                    found.append(lang)
                break
    return found

def identify_language_evidence(title: str = "", artist: str = "", album: str = "", explicit_lang: str = "") -> dict:
    """Identify language only from explicit catalog metadata, explicit title/album tags, or Unicode script.

    Conflicting catalog and track-level evidence is deliberately marked unverified.
    This detects metadata conflicts; it does not analyze the audio itself.
    """
    if is_instrumental_track(title, album):
        return {
            "language": "not_applicable", "confidence": "high",
            "evidence": "instrumental_tag", "is_multilingual": False,
            "is_not_applicable": True, "detected_languages": []
        }

    text = f"{title} {album}"
    tag_langs = _extract_explicit_langs_from_text(text)
    script_langs = []
    for script_regex, lang in LANG_SCRIPTS:
        if script_regex.search(title or "") or script_regex.search(album or ""):
            if lang not in script_langs:
                script_langs.append(lang)

    text_langs = list(dict.fromkeys(tag_langs + script_langs))
    exp = _canonical_language(explicit_lang) if explicit_lang else ""
    known_langs = set(LANG_KEYWORDS)

    if exp == "not_applicable":
        return {
            "language": "not_applicable", "confidence": "high",
            "evidence": "explicit_metadata", "is_multilingual": False,
            "is_not_applicable": True, "detected_languages": []
        }

    if exp == "multilingual":
        return {
            "language": "multilingual", "confidence": "high",
            "evidence": "explicit_metadata", "is_multilingual": True,
            "is_not_applicable": False, "detected_languages": text_langs
        }

    # Do not let a catalog language silently override a contradictory language
    # tag or script found on the actual track/album record.
    if exp in known_langs and any(lang != exp for lang in text_langs):
        conflicts = list(dict.fromkeys([exp] + text_langs))
        return {
            "language": "", "confidence": "none",
            "evidence": "conflicting_metadata", "is_multilingual": False,
            "is_not_applicable": False, "detected_languages": conflicts,
            "conflicting_languages": conflicts
        }

    if exp in known_langs:
        return {
            "language": exp, "confidence": "high",
            "evidence": "explicit_metadata", "is_multilingual": False,
            "is_not_applicable": False, "detected_languages": [exp]
        }

    if len(text_langs) > 1:
        return {
            "language": "multilingual", "confidence": "high",
            "evidence": "multiple_track_language_signals", "is_multilingual": True,
            "is_not_applicable": False, "detected_languages": text_langs
        }
    if len(text_langs) == 1:
        evidence = "explicit_tag" if text_langs[0] in tag_langs else "unicode_script"
        return {
            "language": text_langs[0], "confidence": "high",
            "evidence": evidence, "is_multilingual": False,
            "is_not_applicable": False, "detected_languages": text_langs
        }

    return {
        "language": "", "confidence": "none", "evidence": "missing_metadata",
        "is_multilingual": False, "is_not_applicable": False,
        "detected_languages": []
    }

def detect_song_language(title: str = "", artist: str = "", album: str = "", url: str = "", playlist_name: str = "", fallback_lang: str = "") -> str:
    """Robust multi-modal language detector: extracts authentic song language from URL, tags, Unicode scripts, pan-Indian catalogs, and artist knowledge."""
    combined = f"{url} {playlist_name} {title} {album} {artist}".lower()
    
    # 0. Check explicit language indicators in title/album/URL text first
    for lang, keywords in LANG_KEYWORDS.items():
        for kw in keywords:
            pattern = r'(?:\b|_|-)' + re.escape(kw) + r'(?:\b|_|-)'
            if re.search(pattern, combined):
                return lang

    # 1. Check known pan-Indian multilingual track titles
    norm_t = re.sub(r'[^a-z0-9 ]', '', (title or "").lower()).strip()
    for song_key, s_lang in MULTILINGUAL_SOUNDTRACK_SONGS.items():
        if song_key in norm_t:
            return s_lang

    # 2. Check Unicode Script
    for script_regex, lang in LANG_SCRIPTS:
        if script_regex.search(title or "") or script_regex.search(artist or "") or script_regex.search(album or ""):
            return lang

    # 3. Check Known Artist Mapping
    clean_art = re.sub(r'[^a-z\s]', '', (artist or "").lower()).strip()
    for art_name, lang in KNOWN_ARTIST_LANGUAGES.items():
        if art_name in clean_art:
            return lang

    # 4. Fallback to playlist/album context if known
    if fallback_lang:
        return fallback_lang.lower().strip()

    return ""

def check_artists_match(target_artist: str, cand_artist: str) -> bool:
    """Verifies singer/composer consistency allowing for collaborative credits, feat, and abbreviations."""
    if not target_artist or not cand_artist:
        return True
    t_arts = [normalize_music_str(a) for a in re.split(r'[,/&]|feat\.?|ft\.?', target_artist, flags=re.I) if a.strip()]
    c_arts = [normalize_music_str(a) for a in re.split(r'[,/&]|feat\.?|ft\.?', cand_artist, flags=re.I) if a.strip()]
    for ta in t_arts:
        if not ta: continue
        for ca in c_arts:
            if not ca: continue
            if ta == ca or ta in ca or ca in ta:
                return True
            if 'balasubrahmanyam' in ta and 'spb' in ca: return True
            if 'balasubrahmanyam' in ca and 'spb' in ta: return True
            if 'rahman' in ta and ('arr' in ca or 'a.r.' in cand_artist.lower()): return True
            if 'rahman' in ca and ('arr' in ta or 'a.r.' in target_artist.lower()): return True
    return False

def verify_song_details(target: dict, cand: dict, matched: bool = True) -> dict:
    """Verifies song identity, language identity, and metadata independently without fabricating verification."""
    t_title = target.get('title', '')
    t_artist = target.get('artist', '')
    t_album = target.get('album', '')
    t_dur = target.get('duration_seconds') or 0

    c_title = cand.get('title', '')
    c_artist = cand.get('artist', '')
    c_album = cand.get('album', '')
    c_dur = cand.get('duration_seconds') or 0

    orig_ev = identify_language_evidence(
        title=t_title,
        artist=t_artist,
        album=t_album,
        explicit_lang=target.get('explicit_language') or target.get('language') or ""
    )
    cand_ev = identify_language_evidence(
        title=c_title,
        artist=c_artist,
        album=c_album,
        explicit_lang=cand.get('explicit_language') or cand.get('language') or ""
    ) if matched else {
        "language": "",
        "confidence": "none",
        "evidence": "unmatched",
        "is_multilingual": False,
        "is_not_applicable": False,
        "detected_languages": []
    }

    t_lang = orig_ev["language"]
    c_lang = cand_ev["language"]

    # 1. Language verification status (strict evidence-based)
    lang_verified = False
    if orig_ev["is_not_applicable"] or cand_ev["is_not_applicable"]:
        verification_status = "NOT_APPLICABLE"
    elif orig_ev["is_multilingual"] or cand_ev["is_multilingual"]:
        if not matched:
            verification_status = "UNVERIFIED"
        elif orig_ev["detected_languages"] and cand_ev["detected_languages"] and not (set(orig_ev["detected_languages"]) & set(cand_ev["detected_languages"])):
            verification_status = "MISMATCH"
        else:
            verification_status = "MULTILINGUAL"
            lang_verified = True
    elif not matched:
        verification_status = "MISMATCH" if cand.get("language_mismatch") else "UNVERIFIED"
    elif t_lang and c_lang:
        if t_lang == c_lang and orig_ev["confidence"] == "high" and cand_ev["confidence"] == "high":
            verification_status = "VERIFIED"
            lang_verified = True
        else:
            verification_status = "MISMATCH"
    else:
        verification_status = "UNVERIFIED"

    # 2. Title verification
    t_norm = normalize_music_str(t_title)
    c_norm = normalize_music_str(c_title)
    sim = difflib.SequenceMatcher(None, t_norm, c_norm).ratio() if (t_norm or c_norm) else 0.0
    title_verified = bool(matched and (sim >= 0.55 or (t_norm and (t_norm in c_norm or c_norm in t_norm))))

    # 3. Artist verification
    art_verified = bool(matched and check_artists_match(t_artist, c_artist))

    # 4. Album / Movie verification
    alb_verified = False
    clean_t_alb = clean_album_name(t_album)
    clean_c_alb = clean_album_name(c_album)
    if matched and clean_t_alb and clean_c_alb:
        t_alb_norm = normalize_music_str(clean_t_alb)
        c_alb_norm = normalize_music_str(clean_c_alb)
        if t_alb_norm and c_alb_norm:
            alb_verified = (t_alb_norm in c_alb_norm or c_alb_norm in t_alb_norm or any(w in c_alb_norm for w in t_alb_norm.split() if len(w) > 3))

    # 5. Duration verification
    dur_verified = False
    if matched and t_dur > 0 and c_dur > 0:
        dur_verified = (abs(t_dur - c_dur) <= 25)

    effective_lang = c_lang or t_lang or ''
    confidence = "high" if verification_status in ("VERIFIED", "MULTILINGUAL", "NOT_APPLICABLE") else ("low" if (t_lang or c_lang) else "none")
    status_label_map = {
        "VERIFIED": f"VERIFIED • {effective_lang.title()}",
        "MISMATCH": f"MISMATCH ({t_lang.title() or '?'} ≠ {c_lang.title() or '?'})",
        "MULTILINGUAL": "MULTILINGUAL",
        "NOT_APPLICABLE": "NOT_APPLICABLE",
        "UNVERIFIED": "UNVERIFIED",
    }

    identity_verified = bool(
        matched and title_verified and (art_verified or alb_verified or dur_verified)
    )

    return {
        'verified': (verification_status == "VERIFIED" and identity_verified),
        'identity_verified': identity_verified,
        'verification_status': verification_status,
        'language': effective_lang,
        'original_language': t_lang,
        'resolved_language': c_lang,
        'language_confidence': confidence,
        'language_evidence': orig_ev["evidence"],
        'resolved_language_evidence': cand_ev["evidence"],
        'language_verified': lang_verified,
        'title_verified': title_verified,
        'artist_verified': art_verified,
        'album_verified': alb_verified,
        'duration_verified': dur_verified,
        'status': status_label_map[verification_status]
    }

def calculate_match_score(target_title: str, target_artist: str, target_dur_s: int, cand_title: str, cand_artist: str, cand_dur_s: int, target_album: str = "", cand_album: str = "", target_lang: str = "", cand_lang: str = "") -> float:
    t_norm = normalize_music_str(target_title)
    c_norm = normalize_music_str(cand_title)
    sim = difflib.SequenceMatcher(None, t_norm, c_norm).ratio()
    score = sim * 50.0
    
    # Exact or prefix match
    if t_norm == c_norm:
        score += 35.0
    elif c_norm.startswith(t_norm) or t_norm in c_norm:
        score += 20.0
        
    # STRICT ANTI-MASHUP RULE: "i dont want song1 x song2 songs"
    target_is_mashup = any(x in target_title.lower() for x in [' x ', 'mashup', 'remix'])
    if not target_is_mashup:
        cand_lower = cand_title.lower()
        if any(x in cand_lower for x in [' x ', 'mashup', 'remix', 'lofi', 'slowed', 'reverb', 'dj ', 'cover']):
            return -200.0 # Strictly disqualify!

    # Heavy penalty for unwanted words (mashups, remixes, lofi, etc.) unless explicitly present in target
    unwanted = ['mashup', 'remix', 'lofi', 'slowed', 'reverb', 'cover', 'dj', 'mix', 'instrumental', 'short', 'reels', 'bgm', 'status', 'karaoke']
    for u in unwanted:
        if u in c_norm and u not in t_norm:
            score -= 60.0

    # STRICT LANGUAGE MATCHING & ANTI-WRONG-DUB RULE
    t_lang_clean = (target_lang or "").lower().strip()
    c_lang_clean = (cand_lang or "").lower().strip()
    if t_lang_clean:
        if c_lang_clean:
            if t_lang_clean == c_lang_clean:
                score += 60.0 # Massive bonus for confirmed language match!
            else:
                return -250.0 # STRICT DISQUALIFICATION! Candidate is in a different language!
        
        # Check candidate title for conflicting language tags
        cand_title_lower = cand_title.lower()
        major_langs = ['tamil', 'telugu', 'hindi', 'malayalam', 'kannada', 'punjabi', 'bengali', 'marathi', 'gujarati', 'bhojpuri', 'english']
        for ml in major_langs:
            if ml != t_lang_clean:
                if f'({ml})' in cand_title_lower or f'[{ml}]' in cand_title_lower or f'- {ml}' in cand_title_lower or f' {ml} version' in cand_title_lower or f'in {ml}' in cand_title_lower:
                    return -250.0 # Candidate title explicitly states conflicting language!
        
        # Bonus if candidate title contains target language explicitly
        if f'({t_lang_clean})' in cand_title_lower or f'[{t_lang_clean}]' in cand_title_lower or f'{t_lang_clean} version' in cand_title_lower:
            score += 40.0
            
    # Artist match with acronym awareness
    if check_artists_match(target_artist, cand_artist):
        score += 30.0
            
    # Duration match (within ±12s gives +25 boost, >60s difference is penalized)
    if target_dur_s and cand_dur_s:
        diff = abs(target_dur_s - cand_dur_s)
        if diff <= 12:
            score += 25.0
        elif diff <= 25:
            score += 12.0
        elif diff > 60:
            score -= 30.0

    # Movie / Album Second Confirmation Bonus & Mismatch Penalty
    clean_t_alb = clean_album_name(target_album)
    clean_c_alb = clean_album_name(cand_album)
    if clean_t_alb and clean_c_alb:
        t_alb_norm = normalize_music_str(clean_t_alb)
        c_alb_norm = normalize_music_str(clean_c_alb)
        if t_alb_norm and c_alb_norm:
            if t_alb_norm == c_alb_norm:
                score += 45.0  # Exact movie match confirmation!
            elif t_alb_norm in c_alb_norm or c_alb_norm in t_alb_norm:
                score += 35.0  # Movie name in soundtrack/album title
            else:
                t_words = [w for w in t_alb_norm.split() if len(w) > 2]
                c_words = [w for w in c_alb_norm.split() if len(w) > 2]
                overlap = [w for w in t_words if w in c_words]
                if overlap:
                    score += 25.0
                else:
                    score -= 40.0
            
    return score

SHORTENER_DOMAINS = ['spotify.link', 'spoti.fi', 'youtu.be', 'apple.co', 'linktr.ee', 't.co', 'bit.ly', 'tinyurl.com']

def url_host_is(url: str, domains: List[str]) -> bool:
    """True if url is http(s) and its host is one of domains (or a subdomain of one).
    Checks the parsed host, not a substring, so 'http://10.0.0.1/?x=bit.ly' does not pass."""
    try:
        parsed = urllib.parse.urlparse(url or "")
    except Exception:
        return False
    if parsed.scheme not in ("http", "https"):
        return False
    host = (parsed.hostname or "").lower().rstrip(".")
    return any(host == d or host.endswith("." + d) for d in domains)

def is_public_hostname(host: str) -> bool:
    """True only if every address the host resolves to is a public internet address."""
    import ipaddress
    if not host:
        return False
    try:
        infos = socket.getaddrinfo(host, None)
    except Exception:
        return False
    for info in infos:
        try:
            ip = ipaddress.ip_address(info[4][0].split("%")[0])
        except ValueError:
            return False
        if not ip.is_global:
            return False
    return bool(infos)

class _PublicOnlyRedirectHandler(urllib.request.HTTPRedirectHandler):
    """Refuses redirects to private/internal addresses (e.g. a short link pointing at 127.0.0.1)."""
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        parsed = urllib.parse.urlparse(newurl)
        if parsed.scheme not in ("http", "https") or not is_public_hostname(parsed.hostname or ""):
            raise urllib.error.URLError(f"Blocked redirect to non-public address: {parsed.hostname}")
        return super().redirect_request(req, fp, code, msg, headers, newurl)

_PUBLIC_URL_OPENER = urllib.request.build_opener(_PublicOnlyRedirectHandler)

def safe_urlopen(req: urllib.request.Request, timeout: float = 10):
    """urlopen for URLs that came from users: only public hosts, including after redirects."""
    parsed = urllib.parse.urlparse(req.full_url)
    if parsed.scheme not in ("http", "https") or not is_public_hostname(parsed.hostname or ""):
        raise urllib.error.URLError(f"Blocked request to non-public address: {parsed.hostname}")
    return _PUBLIC_URL_OPENER.open(req, timeout=timeout)

def unshorten_url(url: str) -> str:
    """Expands short URLs (spotify.link, youtu.be, etc.) and strips tracking parameters cleanly without corrupting query strings."""
    clean = (url or "").strip()
    clean = re.sub(r'[\.\,\s;:]+$', '', clean)
    if url_host_is(clean, SHORTENER_DOMAINS):
        try:
            req = urllib.request.Request(
                clean,
                headers={"User-Agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 16_5 like Mac OS X) AppleWebKit/605.1.15"}
            )
            with safe_urlopen(req, timeout=6) as resp:
                resolved = resp.geturl()
                if resolved:
                    clean = resolved
        except Exception:
            pass

    # Strip query tracking parameters safely using urllib.parse to avoid corrupted URLs like && or ?&
    try:
        parsed = urllib.parse.urlparse(clean)
        if parsed.query:
            qs = urllib.parse.parse_qs(parsed.query, keep_blank_values=True)
            filtered_qs = {
                k: v for k, v in qs.items()
                if not (k.startswith('utm_') or k in ['si', 'feature', 'context', 'app', 'nd', 'from'])
            }
            new_query = urllib.parse.urlencode(filtered_qs, doseq=True)
            clean = urllib.parse.urlunparse((parsed.scheme, parsed.netloc, parsed.path, parsed.params, new_query, parsed.fragment))
    except Exception:
        clean = re.sub(r'([?&])(si|utm_[a-zA-Z0-9_-]+|feature|context)=[^&#]*', '', clean)
        clean = re.sub(r'&+', '&', clean).replace('?&', '?').rstrip('?&')

    return clean


def clean_youtube_video_title(title: str):
    """Strips YouTube noise tags (Official Music Video, 4K, Audio, etc.) and extracts artist/title if formatted as 'Artist - Title'."""
    if not title:
        return "", ""
    t = re.sub(r'[\(\[](?:Official\s*(?:Music\s*)?Video|Official\s*Audio|Official\s*Visualizer|Lyric\s*Video|HD|4K|Audio|Visualizer|Music\s*Video|Lyric|Video)[\)\]]', '', title, flags=re.I)
    t = re.sub(r'\s*\|\s*.*$', '', t)
    t = t.strip()

    artist = ""
    # Check if formatted as "Artist - Title"
    if ' - ' in t:
        parts = t.split(' - ', 1)
        artist = parts[0].strip()
        t = parts[1].strip()

    return t or title.strip(), artist



def make_unmatched_import_track(track: dict, position: int = 0, reason: str = "No confident match found") -> dict:
    """Creates a visible placeholder without dropping or substituting an original playlist entry."""
    track = track if isinstance(track, dict) else {}
    title = (track.get("title") or "").strip() or f"Unavailable track {position or ''}".strip()
    artist = (track.get("artist") or "").strip()
    album = (track.get("album") or "").strip()
    duration_seconds = track.get("duration_seconds") or 0
    if not duration_seconds and track.get("duration_ms"):
        duration_seconds = int(round(track.get("duration_ms", 0) / 1000.0))
    original_position = track.get("original_position") or position or None
    return {
        "id": f"unmatched_{original_position or 'x'}_{abs(hash((title, artist, album))) % 1000000}",
        "title": title, "artist": artist or "Unknown Artist",
        "album": album or "Imported Playlist",
        "duration": format_duration(duration_seconds) if duration_seconds else "0:00",
        "duration_seconds": duration_seconds, "cover_url": track.get("cover_url") or "",
        "stream_url": "", "badge": "Unmatched", "source": "unmatched",
        "matched": False, "match_tier": 5, "match_score": 0,
        "audio_quality": "Unmatched", "resolution_source": "Unmatched",
        "original_title": track.get("title") or title, "original_artist": artist,
        "original_album": album, "original_language": track.get("language") or "",
        "resolved_title": "", "resolved_artist": "", "resolved_language": "",
        "language_confidence": "none", "verification_status": "UNVERIFIED",
        "language": track.get("language") or "", "verified": False,
        "original_position": original_position, "unmatched_reason": reason,
        "verification": {
            "verified": False, "verification_status": "UNVERIFIED",
            "identity_verified": False, "language_verified": False,
            "language": track.get("language") or "",
            "original_language": track.get("language") or "", "resolved_language": "",
            "language_confidence": "none", "title_verified": False,
            "artist_verified": False, "album_verified": False,
            "duration_verified": False, "status": "UNVERIFIED"
        }
    }


def verify_direct_source_track(song: dict, platform: str = "JioSaavn") -> dict:
    """Uses source-ID identity and catalog language evidence; never self-compares a record."""
    language_ev = identify_language_evidence(
        title=song.get("title", ""), artist=song.get("artist", ""),
        album=song.get("album", ""),
        explicit_lang=song.get("language") or song.get("explicit_language") or ""
    )
    if language_ev["is_not_applicable"]:
        status = "NOT_APPLICABLE"
    elif language_ev["is_multilingual"]:
        status = "MULTILINGUAL"
    elif language_ev["language"] and language_ev["confidence"] == "high":
        status = "VERIFIED"
    else:
        status = "UNVERIFIED"
    identity_verified = bool(song.get("raw_id") or song.get("id"))
    effective_lang = language_ev["language"]
    return {
        "verified": bool(identity_verified and status == "VERIFIED"),
        "identity_verified": identity_verified, "verification_status": status,
        "language": effective_lang, "original_language": effective_lang,
        "resolved_language": effective_lang, "language_confidence": language_ev["confidence"],
        "language_evidence": f"{platform.lower()}_source_metadata:{language_ev['evidence']}",
        "resolved_language_evidence": f"{platform.lower()}_source_metadata:{language_ev['evidence']}",
        "language_verified": status in ("VERIFIED", "MULTILINGUAL", "NOT_APPLICABLE"),
        "title_verified": identity_verified, "artist_verified": bool(song.get("artist")),
        "album_verified": bool(song.get("album")), "duration_verified": False,
        "status": status
    }


_SPOTIFY_TOKEN_CACHE = {"token": "", "expires": 0.0}
_SPOTIFY_TOKEN_LOCK = threading.Lock()


def _get_spotify_api_token() -> str:
    """Fetches and caches a Spotify Web API Client Credentials token when env vars are configured."""
    client_id = (os.getenv("SPOTIFY_CLIENT_ID") or "").strip()
    client_secret = (os.getenv("SPOTIFY_CLIENT_SECRET") or "").strip()
    if not client_id or not client_secret:
        return ""
    now = time.time()
    with _SPOTIFY_TOKEN_LOCK:
        if _SPOTIFY_TOKEN_CACHE["token"] and now < _SPOTIFY_TOKEN_CACHE["expires"]:
            return _SPOTIFY_TOKEN_CACHE["token"]
        try:
            creds = base64.b64encode(f"{client_id}:{client_secret}".encode("utf-8")).decode("ascii")
            body = urllib.parse.urlencode({"grant_type": "client_credentials"}).encode("utf-8")
            req = urllib.request.Request(
                "https://accounts.spotify.com/api/token",
                data=body,
                headers={
                    "Authorization": f"Basic {creds}",
                    "Content-Type": "application/x-www-form-urlencoded",
                },
                method="POST",
            )
            with urllib.request.urlopen(req, timeout=8) as resp:
                data = json.loads(resp.read().decode("utf-8"))
            token = data.get("access_token") or ""
            expires_in = int(data.get("expires_in") or 3600)
            if token:
                _SPOTIFY_TOKEN_CACHE["token"] = token
                _SPOTIFY_TOKEN_CACHE["expires"] = now + max(60, expires_in - 60)
                return token
        except Exception as e:
            logger.warning(f"Spotify API token fetch failed: {e}")
    return ""


def _spotify_api_get(url: str, token: str) -> Optional[dict]:
    req = urllib.request.Request(
        url,
        headers={"Authorization": f"Bearer {token}", "User-Agent": "Musiqora/2.0"},
    )
    with urllib.request.urlopen(req, timeout=10) as resp:
        return json.loads(resp.read().decode("utf-8"))


def _fetch_spotify_via_api(entity_type: str, entity_id: str) -> Optional[dict]:
    """Reads track, album, artist, or playlist metadata (including exact album names & ISRCs)
    from Spotify's official Web API when SPOTIFY_CLIENT_ID/SECRET are configured."""
    token = _get_spotify_api_token()
    if not token:
        return None
    try:
        if entity_type == "track":
            data = _spotify_api_get(f"https://api.spotify.com/v1/tracks/{entity_id}", token)
            if not data or not data.get("name"):
                return None
            title = data["name"].strip()
            artists = ", ".join(a.get("name", "").strip() for a in (data.get("artists") or []) if a.get("name"))
            alb = data.get("album") or {}
            album_name = (alb.get("name") or "").strip()
            imgs = alb.get("images") or []
            cover = imgs[0].get("url", "") if imgs else ""
            dur_ms = int(data.get("duration_ms") or 0)
            isrc = (data.get("external_ids") or {}).get("isrc", "")
            t_ev = identify_language_evidence(title=title, artist=artists, album=album_name)
            return {
                "platform": "Spotify",
                "name": title,
                "description": f"Single by {artists}" if artists else "Imported from Spotify",
                "cover_url": cover,
                "tracks": [{
                    "title": title,
                    "artist": artists,
                    "album": album_name,
                    "duration_ms": dur_ms,
                    "duration_seconds": int(round(dur_ms / 1000.0)) if dur_ms else 0,
                    "preview_url": data.get("preview_url") or "",
                    "cover_url": cover,
                    "isrc": isrc,
                    "language": t_ev["language"],
                }],
            }

        if entity_type == "album":
            data = _spotify_api_get(f"https://api.spotify.com/v1/albums/{entity_id}", token)
            if not data or not data.get("name"):
                return None
            album_name = data["name"].strip()
            imgs = data.get("images") or []
            cover = imgs[0].get("url", "") if imgs else ""
            tracks = []
            page = data.get("tracks") or {}
            while page and len(tracks) < 500:
                for it in (page.get("items") or []):
                    title = (it.get("name") or "").strip()
                    if not title:
                        continue
                    artists = ", ".join(a.get("name", "").strip() for a in (it.get("artists") or []) if a.get("name"))
                    dur_ms = int(it.get("duration_ms") or 0)
                    t_ev = identify_language_evidence(title=title, artist=artists, album=album_name)
                    tracks.append({
                        "title": title,
                        "artist": artists,
                        "album": album_name,
                        "duration_ms": dur_ms,
                        "duration_seconds": int(round(dur_ms / 1000.0)) if dur_ms else 0,
                        "preview_url": it.get("preview_url") or "",
                        "cover_url": cover,
                        "language": t_ev["language"],
                    })
                next_url = page.get("next")
                page = _spotify_api_get(next_url, token) if (next_url and len(tracks) < 500) else None
            return {
                "platform": "Spotify",
                "name": album_name,
                "description": f"Album • {len(tracks)} tracks",
                "cover_url": cover,
                "tracks": tracks,
            }

        if entity_type == "playlist":
            data = _spotify_api_get(f"https://api.spotify.com/v1/playlists/{entity_id}", token)
            if not data:
                return None
            pl_name = (data.get("name") or "Spotify Playlist").strip()
            pl_desc = clean_html(data.get("description") or "") or "Imported from Spotify"
            imgs = data.get("images") or []
            cover = imgs[0].get("url", "") if imgs else ""
            tracks = []
            page = data.get("tracks") or {}
            while page and len(tracks) < 500:
                for entry in (page.get("items") or []):
                    tr = (entry or {}).get("track")
                    if not tr or not tr.get("name"):
                        continue
                    title = tr["name"].strip()
                    artists = ", ".join(a.get("name", "").strip() for a in (tr.get("artists") or []) if a.get("name"))
                    alb = tr.get("album") or {}
                    track_album = (alb.get("name") or "").strip()
                    t_imgs = alb.get("images") or []
                    t_cover = t_imgs[0].get("url", "") if t_imgs else cover
                    dur_ms = int(tr.get("duration_ms") or 0)
                    isrc = (tr.get("external_ids") or {}).get("isrc", "")
                    t_ev = identify_language_evidence(title=title, artist=artists, album=track_album)
                    tracks.append({
                        "title": title,
                        "artist": artists,
                        "album": track_album,
                        "duration_ms": dur_ms,
                        "duration_seconds": int(round(dur_ms / 1000.0)) if dur_ms else 0,
                        "preview_url": tr.get("preview_url") or "",
                        "cover_url": t_cover,
                        "isrc": isrc,
                        "language": t_ev["language"],
                    })
                next_url = page.get("next")
                page = _spotify_api_get(next_url, token) if (next_url and len(tracks) < 500) else None
            return {
                "platform": "Spotify",
                "name": pl_name,
                "description": pl_desc,
                "cover_url": cover,
                "tracks": tracks,
            }

        if entity_type == "artist":
            artist_info = _spotify_api_get(f"https://api.spotify.com/v1/artists/{entity_id}", token) or {}
            top_data = _spotify_api_get(f"https://api.spotify.com/v1/artists/{entity_id}/top-tracks?market=IN", token) or {}
            artist_name = (artist_info.get("name") or "Spotify Artist").strip()
            imgs = artist_info.get("images") or []
            cover = imgs[0].get("url", "") if imgs else ""
            tracks = []
            for tr in (top_data.get("tracks") or []):
                title = (tr.get("name") or "").strip()
                if not title:
                    continue
                artists = ", ".join(a.get("name", "").strip() for a in (tr.get("artists") or []) if a.get("name")) or artist_name
                alb = tr.get("album") or {}
                track_album = (alb.get("name") or f"{artist_name} Hits").strip()
                t_imgs = alb.get("images") or []
                t_cover = t_imgs[0].get("url", "") if t_imgs else cover
                dur_ms = int(tr.get("duration_ms") or 0)
                t_ev = identify_language_evidence(title=title, artist=artists, album=track_album)
                tracks.append({
                    "title": title,
                    "artist": artists,
                    "album": track_album,
                    "duration_ms": dur_ms,
                    "duration_seconds": int(round(dur_ms / 1000.0)) if dur_ms else 0,
                    "preview_url": tr.get("preview_url") or "",
                    "cover_url": t_cover,
                    "language": t_ev["language"],
                })
            if tracks:
                return {
                    "platform": "Spotify",
                    "name": f"{artist_name} - Top Tracks",
                    "description": f"Top hits by {artist_name}",
                    "cover_url": cover,
                    "tracks": tracks,
                }
    except Exception as e:
        logger.warning(f"Spotify official API fallback notice ({entity_type}/{entity_id}): {e}")
    return None


def _apple_artwork_url(item: dict, size: int = 300) -> str:
    art = ((item or {}).get("artwork") or {}).get("dictionary") or {}
    url = art.get("url") or ""
    return url.replace("{w}", str(size)).replace("{h}", str(size)).replace("{f}", "jpg") if url else ""


def _apple_link_titles(links) -> list:
    return [str(l.get("title")).strip() for l in (links or []) if isinstance(l, dict) and l.get("title")]


def parse_apple_music_server_data(data: dict) -> dict:
    """Reads an Apple Music album/playlist page's serialized-server-data.
    Only the track list sections are used (not "other versions" or videos).
    Album tracks carry no artist or artwork of their own, so those come from the header."""
    page = ((data or {}).get("data") or [{}])[0].get("data") or {}
    sections = page.get("sections") or []
    name, header_artists, cover, desc = "", [], "", ""
    for sec in sections:
        if sec.get("itemKind") == "containerDetailHeaderLockup" and sec.get("items"):
            hdr = sec["items"][0] or {}
            name = (hdr.get("title") or "").strip()
            header_artists = _apple_link_titles(hdr.get("subtitleLinks"))
            cover = _apple_artwork_url(hdr)
            break
    is_album = "/album/" in (page.get("canonicalURL") or "") or any(
        str(sec.get("id", "")).startswith("album-") for sec in sections)
    tracks = []
    for sec in sections:
        if sec.get("itemKind") != "trackLockup":
            continue
        for it in sec.get("items") or []:
            if not isinstance(it, dict) or not it.get("title"):
                continue
            artists = _apple_link_titles(it.get("subtitleLinks")) or header_artists
            album_links = _apple_link_titles(it.get("tertiaryLinks") or it.get("tertiaryTitleLinks"))
            album = album_links[0] if album_links else (name if is_album else "")
            artist = ", ".join(artists)
            title = str(it["title"]).strip()
            entry = {
                "title": title, "artist": artist, "album": album,
                "cover_url": _apple_artwork_url(it) or cover,
                "language": identify_language_evidence(title=title, artist=artist, album=album)["language"],
            }
            if isinstance(it.get("duration"), (int, float)) and it["duration"] > 0:
                entry["duration_ms"] = int(it["duration"])
            tracks.append(entry)
    seo = page.get("seoData") or {}
    if header_artists and name:
        desc = f"{name} by {', '.join(header_artists)}"
    return {
        "name": name or seo.get("ogTitle") or "",
        "description": desc or seo.get("description") or "",
        "cover_url": cover,
        "tracks": tracks,
    }


EMPTY_PLAYLIST_MESSAGE = ("No songs found at this link. The playlist may be private, empty or deleted; "
                          "make it public and try again.")


def parse_external_playlist_safely(url: str):
    """parse_external_playlist, but a dead link, a 404 or a changed page returns None
    (shown as "could not read this link") instead of a server error. A link that
    was read but contains no songs returns {"empty": True}."""
    try:
        parsed = parse_external_playlist(url)
    except Exception as exc:
        logger.warning(f"Playlist link could not be read ({url[:120]}): {exc}")
        return None
    if parsed and not parsed.get("tracks") and not parsed.get("resolved_songs"):
        return {"empty": True}
    return parsed


def parse_external_playlist(url: str):
    """Extracts metadata and tracklists with multi-tier resilience for Spotify (playlists, albums, singles, artist top tracks),
    Apple Music, JioSaavn, and YouTube Music (including dynamic mixes, RD playlists, albums, and single videos)."""
    clean_url = unshorten_url(url)
    headers = {"User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36"}

    # 1. Spotify (Playlists, Albums, Singles/Tracks, and Artist Top Tracks)
    sp_match = re.search(r'(?:spotify\.com/(?:[a-zA-Z]{2}(?:-[a-zA-Z]{2})?/|intl-[a-z]+/)?(?:embed/)?|spotify:)(playlist|album|track|artist)[:/]([a-zA-Z0-9]+)', clean_url)
    if sp_match:
        entity_type, entity_id = sp_match.group(1), sp_match.group(2)
        api_res = _fetch_spotify_via_api(entity_type, entity_id)
        if api_res and api_res.get("tracks"):
            return api_res
        meta_map = {}
        album_name_global = ""
        cover_global = ""

        # Tier 1A: Fetch main page to extract exact movie/album names and initialState metadata
        if entity_type in ['playlist', 'album', 'track']:
            try:
                page_url = f"https://open.spotify.com/{entity_type}/{entity_id}"
                req_page = urllib.request.Request(page_url, headers=headers)
                with urllib.request.urlopen(req_page, timeout=8) as r_page:
                    html_page = r_page.read().decode('utf-8')

                m_state = re.search(r'<script id="initialState"[^>]*>(.*?)</script>', html_page, re.DOTALL)
                if m_state:
                    raw_state = m_state.group(1).strip()
                    try:
                        d_state = json.loads(raw_state)
                    except Exception:
                        d_state = json.loads(base64.b64decode(raw_state).decode('utf-8'))
                    
                    pl_entities = list(d_state.get('entities', {}).get('items', {}).values())
                    if pl_entities:
                        it0 = pl_entities[0]
                        if entity_type == 'track':
                            alb_obj = it0.get('albumOfTrack') or {}
                            album_name_global = alb_obj.get('name', '') or ''
                            covers = (alb_obj.get('coverArt') or {}).get('sources', [])
                        else:
                            album_name_global = it0.get('name', '') or ''
                            covers = (it0.get('coverArt') or {}).get('sources', [])
                        if covers:
                            cover_global = covers[0].get('url', '')
                        
                        # Content items (Playlists)
                        for it in (it0.get('content') or {}).get('items', []):
                            t_data = (it.get('itemV2') or {}).get('data', {})
                            name = t_data.get('name')
                            uri = t_data.get('uri')
                            album = (t_data.get('albumOfTrack') or {}).get('name')
                            c_sources = ((t_data.get('albumOfTrack') or {}).get('coverArt') or {}).get('sources', [])
                            c_url = c_sources[0].get('url') if c_sources else ''
                            t_artists = [
                                ((ar.get('profile') or {}).get('name') or '').strip()
                                for ar in ((t_data.get('artists') or {}).get('items') or [])
                            ]
                            norm_a = re.sub(r'[^a-z0-9]', '', ','.join(a for a in t_artists if a).lower())
                            if name:
                                entry = {'album': album, 'cover_url': c_url}
                                if uri:
                                    meta_map[uri] = entry
                                norm_k = re.sub(r'[^a-z0-9]', '', name.lower())
                                if norm_a:
                                    meta_map[f"{norm_k}::{norm_a}"] = entry
                                meta_map.setdefault(norm_k, entry)
            except Exception as e:
                logger.debug(f"Spotify initialState extraction notice: {e}")

        # Tier 1B: Fetch Spotify Embed Page (returns rich JSON in __NEXT_DATA__)
        try:
            embed_url = f"https://open.spotify.com/embed/{entity_type}/{entity_id}"
            req = urllib.request.Request(embed_url, headers=headers)
            with urllib.request.urlopen(req, timeout=10) as resp:
                html = resp.read().decode('utf-8')
            match = re.search(r'<script id="__NEXT_DATA__" type="application/json">(.*?)</script>', html)
            if match:
                data = json.loads(match.group(1))
                entity = data.get('props', {}).get('pageProps', {}).get('state', {}).get('data', {}).get('entity', {})
                name = entity.get('name', 'Spotify Music')
                desc = entity.get('description', '')
                cover = cover_global
                images = entity.get('visualIdentity', {}).get('image', [])
                if images:
                    cover = images[0].get('url', '')

                # Case A: Single Track
                if entity_type == 'track':
                    title = entity.get('name', '').strip()
                    artists = ", ".join([a.get('name', '') for a in entity.get('artists', []) if a.get('name')])
                    dur_ms = entity.get('duration', 0)
                    preview_url = entity.get('audioPreview', {}).get('url', '') if isinstance(entity.get('audioPreview'), dict) else ''
                    t_ev = identify_language_evidence(title=title, artist=artists, album=album_name_global)
                    t_lang = t_ev["language"]
                    tracks = [{
                        'title': title,
                        'artist': artists,
                        'album': album_name_global,
                        'duration_ms': dur_ms,
                        'duration_seconds': int(round(dur_ms / 1000.0)) if dur_ms else 0,
                        'preview_url': preview_url,
                        'cover_url': cover,
                        'language': t_lang
                    }]
                    return {
                        'platform': 'Spotify',
                        'name': title,
                        'description': f'Single by {artists}' if artists else 'Imported from Spotify',
                        'cover_url': cover,
                        'tracks': tracks
                    }

                # Case B: Artist Top Tracks
                if entity_type == 'artist':
                    tracks = []
                    for t in entity.get('trackList', []):
                        title = t.get('title', '').strip()
                        artist = (t.get('subtitle') or name).replace('\u00a0', ' ').strip()
                        dur_ms = t.get('duration', 0)
                        if title:
                            t_ev = identify_language_evidence(title=title, artist=artist, album=f'{name} Hits')
                            t_lang = t_ev["language"]
                            tracks.append({
                                'title': title,
                                'artist': artist,
                                'album': f'{name} Hits',
                                'duration_ms': dur_ms,
                                'duration_seconds': int(round(dur_ms / 1000.0)) if dur_ms else 0,
                                'preview_url': t.get('audioPreview', {}).get('url', '') if isinstance(t.get('audioPreview'), dict) else '',
                                'cover_url': cover,
                                'language': t_lang
                            })
                    return {
                        'platform': 'Spotify',
                        'name': f"{name} - Top Tracks",
                        'description': f"Top hits by {name}",
                        'cover_url': cover,
                        'tracks': tracks
                    }

                # Case C: Playlist or Album
                tracks = []
                for t in entity.get('trackList', []):
                    title = t.get('title', '').strip()
                    artist = (t.get('subtitle') or '').replace('\u00a0', ' ').strip()
                    dur_ms = t.get('duration', 0)
                    uri = t.get('uri', '')
                    preview_url = t.get('audioPreview', {}).get('url', '') if isinstance(t.get('audioPreview'), dict) else ''
                    norm_k = re.sub(r'[^a-z0-9]', '', title.lower())
                    norm_a = re.sub(r'[^a-z0-9]', '', artist.lower())
                    meta = meta_map.get(uri) or meta_map.get(f"{norm_k}::{norm_a}") or meta_map.get(norm_k) or {}
                    track_album = meta.get('album', '') or (name if entity_type == 'album' else '')
                    track_cover = meta.get('cover_url') or cover
                    if title:
                        t_ev = identify_language_evidence(title=title, artist=artist, album=track_album)
                        t_lang = t_ev["language"]
                        tracks.append({
                            'title': title,
                            'artist': artist,
                            'album': track_album,
                            'duration_ms': dur_ms,
                            'duration_seconds': int(round(dur_ms / 1000.0)) if dur_ms else 0,
                            'preview_url': preview_url,
                            'cover_url': track_cover,
                            'language': t_lang
                        })
                return {
                    'platform': 'Spotify',
                    'name': name,
                    'description': desc or f"Imported from Spotify ({len(tracks)} songs)",
                    'cover_url': cover,
                    'tracks': tracks
                }
        except Exception as e_embed:
            logger.warning(f"Spotify embed parser notice: {e_embed}")

        # Tier 2: Spotify oEmbed Fallback (Guaranteed to return metadata without scraping blocks)
        try:
            oembed_url = f"https://open.spotify.com/oembed?url=https://open.spotify.com/{entity_type}/{entity_id}"
            req_oe = urllib.request.Request(oembed_url, headers=headers)
            with urllib.request.urlopen(req_oe, timeout=6) as resp:
                oed = json.loads(resp.read().decode('utf-8'))
                title = oed.get('title', 'Spotify Music')
                thumb = oed.get('thumbnail_url', '')

                if entity_type == 'track':
                    song_title = title
                    song_artist = ""
                    if ' - ' in title:
                        parts = title.split(' - ', 1)
                        song_title = parts[0].strip()
                        song_artist = parts[1].replace('song and lyrics by', '').replace('song by', '').strip()
                    t_ev = identify_language_evidence(title=song_title, artist=song_artist)
                    t_lang = t_ev["language"]
                    return {
                        'platform': 'Spotify',
                        'name': song_title,
                        'description': f'Imported from Spotify by {song_artist}' if song_artist else 'Imported from Spotify',
                        'cover_url': thumb,
                        'tracks': [{
                            'title': song_title,
                            'artist': song_artist,
                            'album': '',
                            'duration_ms': 0,
                            'duration_seconds': 210,
                            'cover_url': thumb,
                            'language': t_lang
                        }]
                    }
        except Exception as e_oe:
            logger.warning(f"Spotify oEmbed fallback error: {e_oe}")

    # 2. Apple Music Playlist, Album, or Single Song
    if url_host_is(clean_url, ['music.apple.com']):
        req = urllib.request.Request(clean_url, headers=headers)
        with safe_urlopen(req, timeout=12) as resp:
            html = resp.read().decode('utf-8')
        name = 'Apple Music'
        desc = 'Imported from Apple Music'
        cover = ''
        tracks = []

        match = re.search(r'id="serialized-server-data"[^>]*>(.*?)</script>', html, re.DOTALL)
        if match:
            try:
                parsed_apple = parse_apple_music_server_data(json.loads(match.group(1)))
                tracks = parsed_apple["tracks"]
                name = parsed_apple["name"] or name
                desc = parsed_apple["description"] or desc
                cover = parsed_apple["cover_url"] or cover
            except Exception as exc:
                logger.warning(f"Apple Music page data could not be read: {exc}")

        if not tracks:
            title_match = re.search(r'<meta property="og:title" content="([^"]+)"', html)
            if title_match:
                name = title_match.group(1)
            desc_match = re.search(r'<meta property="og:description" content="([^"]+)"', html)
            if desc_match:
                desc = desc_match.group(1)
            img_match = re.search(r'<meta property="og:image" content="([^"]+)"', html)
            if img_match:
                cover = img_match.group(1)
            apple_path = urllib.parse.urlparse(clean_url).path.lower()
            if '/playlist/' in apple_path or '/album/' in apple_path:
                logger.warning("Apple Music collection tracklist extraction failed; refusing to fabricate a single-track playlist.")
                return None
            tracks = [{'title': name, 'artist': desc, 'album': '', 'cover_url': cover, 'language': identify_language_evidence(title=name, artist=desc)["language"]}]

        return {
            'platform': 'Apple Music',
            'name': name,
            'description': desc or f'Imported from Apple Music ({len(tracks)} songs)',
            'cover_url': cover,
            'tracks': tracks
        }

    # 3. JioSaavn Playlist, Album, or Single Song
    if url_host_is(clean_url, ['jiosaavn.com', 'saavn.com']):
        list_match = re.search(r'featured/[^/]+/([a-zA-Z0-9_-]+)', clean_url) or re.search(r'playlist/[^/]+/([a-zA-Z0-9_-]+)', clean_url)
        if list_match:
            list_id = list_match.group(1)
            api_url = f"https://www.jiosaavn.com/api.php?__call=playlist.getDetails&listid={list_id}&_format=json&api_version=4&ctx=android"
            req = urllib.request.Request(api_url, headers=headers)
            with urllib.request.urlopen(req, timeout=12) as resp:
                data = json.loads(resp.read().decode('utf-8'))
                title = clean_html(data.get('title', 'JioSaavn Playlist'))
                cover = fix_cover_url(data.get('image', ''))
                songs = []
                for source_position, s_item in enumerate(data.get('list', []), 1):
                    s_fmt = format_saavn_song(s_item)
                    s_fmt['original_position'] = source_position
                    ver = verify_direct_source_track(s_fmt, platform='JioSaavn')
                    s_fmt['original_title'] = s_fmt.get('title', '')
                    s_fmt['original_artist'] = s_fmt.get('artist', '')
                    s_fmt['original_album'] = s_fmt.get('album', '')
                    s_fmt['original_language'] = ver['original_language']
                    s_fmt['resolved_title'] = s_fmt.get('title', '')
                    s_fmt['resolved_artist'] = s_fmt.get('artist', '')
                    s_fmt['resolved_language'] = ver['resolved_language']
                    s_fmt['language_confidence'] = ver['language_confidence']
                    s_fmt['verification_status'] = ver['verification_status']
                    s_fmt['matched'] = True
                    s_fmt['audio_quality'] = '320kbps'
                    s_fmt['resolution_source'] = 'Studio 320k'
                    s_fmt['language'] = ver['language']
                    s_fmt['verified'] = ver['verified']
                    s_fmt['verification'] = ver
                    songs.append(s_fmt)
                return {
                    'platform': 'JioSaavn',
                    'name': title,
                    'description': 'Imported from JioSaavn',
                    'cover_url': cover,
                    'resolved_songs': songs
                }

        last_seg = clean_url.split('?')[0].rstrip('/').split('/')[-1]
        token = last_seg if last_seg and len(last_seg) >= 5 and not last_seg.isdigit() else None
        if token:
            for t in ['song', 'playlist', 'album']:
                api_url = f"https://www.jiosaavn.com/api.php?__call=webapi.get&token={urllib.parse.quote(token)}&type={t}&_format=json&ctx=android"
                try:
                    req = urllib.request.Request(api_url, headers={"User-Agent": "Mozilla/5.0"})
                    with urllib.request.urlopen(req, timeout=10) as resp:
                        data = json.loads(resp.read().decode('utf-8'))
                        raw_list = data.get('list') or data.get('songs') or []
                        if not raw_list and t == 'song':
                            if data.get('song'):
                                raw_list = [data]
                            else:
                                raw_list = [v for v in data.values() if isinstance(v, dict) and ('song' in v or 'title' in v)]
                        if raw_list:
                            first_item = raw_list[0]
                            title = clean_html(data.get('title') or data.get('name') or first_item.get('song') or first_item.get('title') or 'JioSaavn Playlist')
                            cover = fix_cover_url(data.get('image') or first_item.get('image', ''))
                            songs = []
                            for source_position, s_item in enumerate(raw_list, 1):
                                s_fmt = format_saavn_song(s_item)
                                s_fmt['original_position'] = source_position
                                ver = verify_direct_source_track(s_fmt, platform='JioSaavn')
                                s_fmt['original_title'] = s_fmt.get('title', '')
                                s_fmt['original_artist'] = s_fmt.get('artist', '')
                                s_fmt['original_album'] = s_fmt.get('album', '')
                                s_fmt['original_language'] = ver['original_language']
                                s_fmt['resolved_title'] = s_fmt.get('title', '')
                                s_fmt['resolved_artist'] = s_fmt.get('artist', '')
                                s_fmt['resolved_language'] = ver['resolved_language']
                                s_fmt['language_confidence'] = ver['language_confidence']
                                s_fmt['verification_status'] = ver['verification_status']
                                s_fmt['matched'] = True
                                s_fmt['audio_quality'] = '320kbps'
                                s_fmt['resolution_source'] = 'Studio 320k'
                                s_fmt['language'] = ver['language']
                                s_fmt['verified'] = ver['verified']
                                s_fmt['verification'] = ver
                                songs.append(s_fmt)
                            return {
                                'platform': 'JioSaavn',
                                'name': title,
                                'description': 'Imported from JioSaavn',
                                'cover_url': cover,
                                'resolved_songs': songs
                            }
                except Exception:
                    pass

    # 4. YouTube & YouTube Music (Playlists, Mixes/RD, Albums, and Single Videos)
    # Host check matters here: yt_dlp's generic extractor would fetch any URL it is given.
    if url_host_is(clean_url, ['youtube.com', 'youtu.be']):
        is_playlist = 'list=' in clean_url
        video_id_match = re.search(r'(?:v=|youtu\.be/|shorts/)([a-zA-Z0-9_-]{11})', clean_url)
        extracted_vid = video_id_match.group(1) if video_id_match else None

        # Robust yt_dlp extraction with ignoreerrors=True (handles deleted/private songs and dynamic mixes)
        try:
            ydl_opts = {
                'extract_flat': True,
                'quiet': True,
                'skip_download': True,
                'ignoreerrors': True,
                'no_warnings': True,
                'playlistend': 500,
                'socket_timeout': 12
            }
            with yt_dlp.YoutubeDL(ydl_opts) as ydl:
                res = ydl.extract_info(clean_url, download=False)
                if res:
                    title = res.get('title', 'YouTube Music')
                    tracks = []
                    entries = res.get('entries')
                    if entries:
                        for entry_index, e in enumerate(entries, 1):
                            if e and e.get('title'):
                                raw_t = e.get('title')
                                c_title, c_artist = clean_youtube_video_title(raw_t)
                                final_artist = c_artist or e.get('uploader', '') or ''
                                tracks.append({
                                    'title': c_title, 'artist': final_artist, 'album': '',
                                    'cover_url': '',
                                    'language': identify_language_evidence(title=c_title, artist=final_artist)["language"],
                                    'original_position': entry_index
                                })
                            else:
                                tracks.append({
                                    'title': f'Unavailable YouTube track {entry_index}',
                                    'artist': '', 'album': '', 'cover_url': '',
                                    'language': '', 'unavailable': True,
                                    'original_position': entry_index
                                })
                    elif res.get('title'):
                        raw_t = res.get('title')
                        c_title, c_artist = clean_youtube_video_title(raw_t)
                        thumb = res.get('thumbnails', [{}])[-1].get('url', '') if res.get('thumbnails') else ''
                        tracks.append({
                            'title': c_title,
                            'artist': c_artist or res.get('uploader', ''),
                            'album': '',
                            'cover_url': thumb,
                            'language': identify_language_evidence(title=c_title, artist=c_artist or res.get('uploader', ''))["language"]
                        })

                    if tracks:
                        cover_img = res.get('thumbnails', [{}])[-1].get('url', '') if res.get('thumbnails') else ''
                        return {
                            'platform': 'YouTube Music',
                            'name': title,
                            'description': f'Imported from YouTube Music ({len(tracks)} tracks)',
                            'cover_url': cover_img,
                            'tracks': tracks
                        }
        except Exception as yt_err:
            logger.warning(f"yt_dlp extractor notice: {yt_err}")

        # Fallback: YouTube oEmbed for single videos or failed mixes with a root video ID
        if extracted_vid and not is_playlist:
            try:
                vid_url = f"https://www.youtube.com/watch?v={extracted_vid}"
                oembed_url = f"https://www.youtube.com/oembed?url={urllib.parse.quote(vid_url)}&format=json"
                req_oe = urllib.request.Request(oembed_url, headers={"User-Agent": "Mozilla/5.0"})
                with urllib.request.urlopen(req_oe, timeout=6) as resp:
                    oed = json.loads(resp.read().decode('utf-8'))
                    raw_title = oed.get('title', 'YouTube Video')
                    author = oed.get('author_name', '')
                    thumb = oed.get('thumbnail_url', '')
                    c_title, c_artist = clean_youtube_video_title(raw_title)
                    final_artist = c_artist or author
                    return {
                        'platform': 'YouTube',
                        'name': c_title,
                        'description': f'Imported from YouTube by {final_artist}',
                        'cover_url': thumb,
                        'tracks': [{'title': c_title, 'artist': final_artist, 'album': '', 'cover_url': thumb, 'language': identify_language_evidence(title=c_title, artist=final_artist)["language"]}]
                    }
            except Exception as oe_err:
                logger.warning(f"YouTube oEmbed fallback failed: {oe_err}")

    return None

def _evaluate_track_candidate(target_meta: dict, orig_ev: dict, src: str, cand: dict) -> dict:
    """Evaluates a single audio candidate against target metadata using strict 5-tier & language rules."""
    raw_title = target_meta["title"]
    clean_search_title = target_meta["clean_title"]
    raw_artist = target_meta["artist"]
    raw_album = target_meta["album"]
    dur_s = target_meta["dur_s"]

    c_title = cand.get("title", "") or ""
    c_artist = cand.get("artist", "") or ""
    c_album = cand.get("album", "") or ""
    c_dur = cand.get("duration_seconds") or 0

    cand_ev = identify_language_evidence(
        title=c_title,
        artist=c_artist,
        album=c_album,
        explicit_lang=cand.get("explicit_language") or cand.get("language") or ""
    )

    # 1. Version compatibility (remix / cover / mashup / lofi / karaoke / dubbed)
    t_low = raw_title.lower()
    c_low = c_title.lower()
    version_markers = ["remix", "cover", "mashup", "lofi", "slowed", "reverb", "karaoke", "dubbed", " x "]
    target_has_marker = any(m in t_low for m in version_markers)
    cand_has_marker = any(m in c_low for m in version_markers)
    if not target_has_marker and cand_has_marker:
        return {"accepted": False, "language_mismatch": False, "tier": 5, "score": -200.0, "cand_ev": cand_ev}
    if "remix" in t_low and "remix" not in c_low:
        return {"accepted": False, "language_mismatch": False, "tier": 5, "score": -150.0, "cand_ev": cand_ev}
    if "cover" in t_low and "cover" not in c_low:
        return {"accepted": False, "language_mismatch": False, "tier": 5, "score": -150.0, "cand_ev": cand_ev}
    if "dubbed" in t_low and "dubbed" not in c_low:
        return {"accepted": False, "language_mismatch": False, "tier": 5, "score": -150.0, "cand_ev": cand_ev}

    # 2. Song title matching
    t_norm = normalize_music_str(clean_search_title)
    c_norm = normalize_music_str(c_title)
    sim = difflib.SequenceMatcher(None, t_norm, c_norm).ratio() if (t_norm or c_norm) else 0.0
    exact_song = bool(t_norm and t_norm == c_norm)
    strong_song = bool(exact_song or sim >= 0.72 or (len(t_norm) >= 4 and (t_norm in c_norm or c_norm in t_norm)))
    song_ok = bool(strong_song or sim >= 0.55)
    if not song_ok:
        return {"accepted": False, "language_mismatch": False, "tier": 5, "score": -100.0, "cand_ev": cand_ev}

    # 3. Artist & Album matching
    artist_ok = bool(raw_artist and c_artist and check_artists_match(raw_artist, c_artist))
    album_ok = False
    clean_t_alb = clean_album_name(raw_album)
    clean_c_alb = clean_album_name(c_album)
    if clean_t_alb and clean_c_alb:
        t_alb_norm = normalize_music_str(clean_t_alb)
        c_alb_norm = normalize_music_str(clean_c_alb)
        if t_alb_norm and c_alb_norm:
            album_ok = (t_alb_norm in c_alb_norm or c_alb_norm in t_alb_norm)

    # YouTube playlists often put the movie name where the singer should be
    # ("Thangamey" by "Naanum Rowdy Dhaan"): treat that as an album match.
    movie_as_artist = False
    if not artist_ok and raw_artist and c_album:
        ra = normalize_music_str(clean_album_name(raw_artist) or raw_artist)
        ca = normalize_music_str(clean_album_name(c_album) or c_album)
        if ca and (ra == ca or (len(ra) >= 4 and (ra in ca or (len(ca) >= 4 and ca in ra)))):
            movie_as_artist = True
            album_ok = True

    duration_close = bool(dur_s and c_dur and abs(dur_s - c_dur) <= 15)
    duration_unknown = not (dur_s and c_dur)
    artist_conflict = bool(raw_artist and c_artist and not artist_ok)
    if artist_conflict and not (album_ok and (duration_close or (movie_as_artist and duration_unknown))):
        return {"accepted": False, "language_mismatch": False, "tier": 5, "score": -220.0, "cand_ev": cand_ev}

    # 4. STRICT per-track language gate.
    # A title/artist/movie match is not enough: dubbed versions can share all
    # three. Only accept a candidate when the source track language is known
    # with high-confidence evidence AND the candidate independently reports
    # the same language. If source language is unknown, do not guess from the
    # playlist name, movie's original language, artist, or search ranking.
    orig_lang = _canonical_language(orig_ev.get("language", ""))
    cand_lang = _canonical_language(cand_ev.get("language", ""))
    if orig_ev.get("is_not_applicable"):
        # Instrumental/BGM entries do not have a vocal language to compare.
        pass
    elif orig_ev.get("is_multilingual"):
        # A multilingual source is not a free pass for any candidate. Require
        # a high-confidence candidate language that is listed on the source,
        # or a multilingual candidate with an overlapping language signal.
        source_langs = set(orig_ev.get("detected_languages") or [])
        candidate_langs = set(cand_ev.get("detected_languages") or [])
        if cand_ev.get("confidence") != "high" or not source_langs or not candidate_langs:
            return {
                "accepted": False, "language_mismatch": False, "tier": 5,
                "score": -300.0, "cand_ev": cand_ev,
                "rejection_reason": "MULTILINGUAL_LANGUAGE_UNVERIFIED"
            }
        if not (source_langs & candidate_langs):
            return {
                "accepted": False, "language_mismatch": True, "tier": 5,
                "score": -350.0, "cand_ev": cand_ev,
                "rejection_reason": "MULTILINGUAL_LANGUAGE_MISMATCH"
            }
    else:
        if orig_lang and orig_ev.get("confidence") == "high":
            if not cand_lang or cand_ev.get("confidence") != "high":
                return {
                    "accepted": False, "language_mismatch": False, "tier": 5,
                    "score": -280.0, "cand_ev": cand_ev,
                    "rejection_reason": "CANDIDATE_LANGUAGE_UNVERIFIED"
                }
            if cand_lang != orig_lang:
                return {
                    "accepted": False, "language_mismatch": True, "tier": 5,
                    "score": -350.0, "cand_ev": cand_ev,
                    "rejection_reason": "LANGUAGE_MISMATCH"
                }
            explicit_c_langs = _extract_explicit_langs_from_text(f"{c_title} {c_album}")
            if any(lang != orig_lang for lang in explicit_c_langs):
                return {
                    "accepted": False, "language_mismatch": True, "tier": 5,
                    "score": -350.0, "cand_ev": cand_ev,
                    "rejection_reason": "EXPLICIT_LANGUAGE_TAG_CONFLICT"
                }

    # 5. Tier Classification (1..4, else 5=Unmatched)
    if exact_song and artist_ok:
        tier = 1
    elif strong_song and artist_ok:
        tier = 2
    elif song_ok and album_ok:
        tier = 3
    elif strong_song and (not raw_artist or not c_artist) and (album_ok or duration_close):
        tier = 4
    else:
        return {"accepted": False, "language_mismatch": False, "tier": 5, "score": 0.0, "cand_ev": cand_ev}

    # Compute tie-breaker score within tier
    lang_bonus = 60.0 if (orig_lang and cand_lang and orig_lang == cand_lang and orig_ev["confidence"] == "high" and cand_ev["confidence"] == "high") else 0.0
    src_bonus = 15.0 if src == "jiosaavn" else (5.0 if src == "yt" else 0.0)
    dur_bonus = 0.0
    if dur_s and c_dur:
        diff = abs(dur_s - c_dur)
        dur_bonus = 20.0 if diff <= 12 else (8.0 if diff <= 25 else (-25.0 if diff > 60 else 0.0))

    # Prefer original movie/OST album posters over generic compilation albums ("This is Kaadhal", "Best Of...", "(From ...)")
    c_alb_low = (c_album or "").lower()
    c_tit_low = (c_title or "").lower()
    comp_markers = (
        "best of", "hits of", "top hits", "superhits", "super hits", "this is ",
        "valentine", "special", "essentials", "non stop", "non-stop", "collection",
        "evergreen", "jukebox", "vol.", "vol ", "playlist", "romantic hits",
        "love diaries", "musical", "forever", "for life", "masterpiece", "big hits",
        "blockbuster", "tunes", "club", "party", "retro"
    )
    is_compilation = bool(
        re.search(r'\(\s*from\s+|\[\s*from\s+', c_tit_low)
        or any(m in c_alb_low for m in comp_markers)
    )
    ost_bonus = -35.0 if is_compilation else (25.0 if c_album else 0.0)

    total_score = (5 - tier) * 100.0 + sim * 50.0 + lang_bonus + src_bonus + dur_bonus + ost_bonus
    return {"accepted": True, "language_mismatch": False, "tier": tier, "score": total_score, "cand_ev": cand_ev}

def _infer_source_language_from_catalog(clean_title: str, raw_artist: str, raw_album: str, dur_s: int) -> str:
    """Safely disambiguates Romanized track language using catalog metadata when
    exact title + album (or title + artist + duration for non-English regional tracks)
    unambiguously point to a single language without conflicting explicit tags."""
    clean_movie = clean_album_name(raw_album)
    primary_artist = raw_artist.split(',')[0].replace('\u00a0', ' ').strip() if raw_artist else ''
    src_artists = [a.replace('\u00a0', ' ').strip() for a in (raw_artist or '').split(',') if a.strip()]
    if not clean_title or (not clean_movie and not (primary_artist and dur_s > 0)):
        return ""

    q = f"{clean_title} {clean_movie}".strip() if clean_movie else f"{clean_title} {primary_artist}".strip()
    try:
        items = online_search(q, n=10, type='songs') or []
        if not clean_movie and len(src_artists) > 1:
            q_full = f"{clean_title} {' '.join(src_artists[:3])}".strip()
            seen = {it.get("id") for it in items if it.get("id")}
            for it in (online_search(q_full, n=5, type='songs') or []):
                if it.get("id") not in seen:
                    items.append(it)
                    if it.get("id"):
                        seen.add(it.get("id"))
    except Exception:
        return ""

    t_norm = normalize_music_str(clean_title)
    alb_norm = normalize_music_str(clean_movie) if clean_movie else ""
    src_explicit_tags = set(_extract_explicit_langs_from_text(f"{clean_title} {raw_album}"))

    matched_entries = []
    for item in items:
        c_title = item.get("title", "") or ""
        c_artist = item.get("artist", "") or ""
        c_album = item.get("album", "") or ""
        c_dur = item.get("duration_seconds") or 0

        c_title_clean = re.sub(r'\(\s*From\s+[^)]+\)|\[\s*From\s+[^\]]+\]|-\s*From\s+.*$', '', c_title, flags=re.I).strip() or c_title
        c_norm = normalize_music_str(c_title_clean)
        sim = difflib.SequenceMatcher(None, t_norm, c_norm).ratio() if (t_norm or c_norm) else 0.0
        if not (t_norm == c_norm or sim >= 0.80):
            continue
        if raw_artist and c_artist and not check_artists_match(raw_artist, c_artist):
            continue
        if alb_norm:
            c_alb_norm = normalize_music_str(clean_album_name(c_album))
            if not c_alb_norm or (alb_norm not in c_alb_norm and c_alb_norm not in alb_norm):
                continue
        if dur_s and c_dur and abs(dur_s - c_dur) > 20:
            continue

        ev = identify_language_evidence(
            title=c_title, artist=c_artist, album=c_album,
            explicit_lang=item.get("explicit_language") or item.get("language") or ""
        )
        lang_val = _canonical_language(ev["language"]) if ev.get("language") else ""
        if ev.get("confidence") == "high" and lang_val not in ("", "multilingual", "not_applicable", "notapplicable"):
            if not alb_norm and lang_val == "english":
                continue
            overlap = sum(1 for sa in src_artists if check_artists_match(sa, c_artist)) if (src_artists and c_artist) else 0
            c_explicit_tags = set(_extract_explicit_langs_from_text(f"{c_title} {c_album}"))
            is_extra_tagged = bool(c_explicit_tags and not c_explicit_tags.issubset(src_explicit_tags))
            matched_entries.append((overlap, is_extra_tagged, lang_val))

    if not matched_entries:
        return ""

    max_overlap = max(e[0] for e in matched_entries)
    best_entries = [e for e in matched_entries if e[0] == max_overlap]
    untagged_langs = {e[2] for e in best_entries if not e[1]}
    tagged_langs = {e[2] for e in best_entries if e[1]}

    if len(untagged_langs) == 1:
        return next(iter(untagged_langs))
    if not untagged_langs and len(tagged_langs) == 1:
        return next(iter(tagged_langs))
    return ""

RECORD_LABEL_NAMES = {
    "tseries", "thinkmusicindia", "thinkmusic", "sonymusicsouth", "sonymusicindia", "saregama",
    "saregamatamil", "saregamamusic", "laharimusic", "lahari", "adityamusic", "zeemusiccompany",
    "zeemusicsouth", "tipsofficial", "tipsmusic", "speedrecords", "divomusic", "muzik247",
    "jungleemusic", "universalmusicindia", "u1records", "sunmusic", "ayngaran", "mangomusic",
    "manoramamusic", "trendmusic", "venusmusic", "eroscomedy", "erosnow", "yrf", "vevo",
}


def is_record_label_name(name: str) -> bool:
    """True when an "artist" is really a record label or YouTube channel name."""
    norm = re.sub(r"[^a-z0-9]", "", (name or "").lower())
    if not norm:
        return False
    norm = re.sub(r"(vevo|official|channel|topic)$", "", norm)
    return norm in RECORD_LABEL_NAMES


_VIDEO_NOISE_RE = re.compile(
    r"(?:\s*[-|:]\s*|\s+)(?:full\s+)?(?:official\s+)?(?:(?:tamil|telugu|hindi|malayalam|kannada|punjabi|english)\s+)?"
    r"(?:(?:full\s+)?song\s+)?(?:lyric(?:al)?\s+|hd\s+|4k\s+|music\s+)?"
    r"(?:video|audio)(?:\s+song)?(?:\s*\|.*)?\s*$|(?:\s*[-|:]\s*|\s+)(?:full\s+song|lyrical|lyrics)\s*$",
    re.I,
)


def strip_video_title_noise(title: str) -> str:
    """'Senjitaley Video' -> 'Senjitaley', 'Hey Mama Video Song' -> 'Hey Mama',
    'KannazhagaVideo' -> 'Kannazhaga'. Leaves the title alone if nothing would remain."""
    t = (title or "").strip()
    if not t:
        return t
    cleaned = re.sub(r"(?<=[a-z])Video(?:\s+Song)?$", "", t)  # 'KannazhagaVideo'
    cleaned = _VIDEO_NOISE_RE.sub("", cleaned).strip(" -|:")
    return cleaned if len(cleaned) >= 2 else t


def resolve_track_to_song(t: dict, preferred_lang: str = ""):
    """Resolves a raw title/artist dict to a playable track with strict per-track language verification and 5-tier matching."""
    raw_title = (t.get('title') or '').strip()
    raw_artist = (t.get('artist') or '').strip()
    raw_album = (t.get('album') or '').strip()
    if t.get("unavailable"):
        return make_unmatched_import_track(t, position=t.get("original_position") or 0,
                                           reason="The source playlist entry was unavailable during extraction.")
    if not raw_title:
        return make_unmatched_import_track(t, position=t.get("original_position") or 0,
                                           reason="The source entry did not contain a usable title.")

    orig_ev = identify_language_evidence(
        title=raw_title,
        artist=raw_artist,
        album=raw_album,
        explicit_lang=t.get('explicit_language') or t.get('language') or ''
    )

    # Clean noise terms from search string while preserving original metadata
    from_match = re.search(r'(?:\(|\[|-\s*)From\s+["\']?([^"\'\)\]]+)["\']?(?:\)|\])?', raw_title, flags=re.I)
    if not raw_album and from_match:
        raw_album = from_match.group(1).strip()
    clean_search_title = re.sub(r'(?:\(\s*From\s+[^)]+\)|\[\s*From\s+[^\]]+\]|-\s*From\s+.*$)', '', raw_title, flags=re.I).strip()
    clean_search_title = re.sub(r'-\s*Remaster(ed)?(\s*\d+)?', '', clean_search_title, flags=re.I).strip()
    clean_search_title = re.sub(r'\(Original Motion Picture Soundtrack\)', '', clean_search_title, flags=re.I).strip()
    clean_search_title = re.sub(r'\(Language:.*?\)', '', clean_search_title, flags=re.I).strip()
    clean_search_title = re.sub(r'[\(\[](?:tamil|telugu|hindi|malayalam|kannada|punjabi|english)[\)\]]', '', clean_search_title, flags=re.I).strip()
    clean_search_title = strip_video_title_noise(clean_search_title)
    if not clean_search_title:
        clean_search_title = raw_title
    if is_record_label_name(raw_artist):
        # YouTube uploads often list the record label/channel as the "artist".
        raw_artist = ""

    primary_artist = raw_artist.split(',')[0].replace('\u00a0', ' ').strip() if raw_artist else ''
    dur_s = t.get('duration_seconds') or (int(round(t.get('duration_ms', 0) / 1000.0)) if t.get('duration_ms') else 0)

    if orig_ev.get("confidence") == "none" and not orig_ev.get("is_not_applicable") and not orig_ev.get("is_multilingual"):
        inferred_lang = _infer_source_language_from_catalog(clean_search_title, raw_artist, raw_album, dur_s)
        if inferred_lang:
            orig_ev = {
                "language": inferred_lang,
                "confidence": "high",
                "evidence": "catalog_track_album_match",
                "is_multilingual": False,
                "is_not_applicable": False,
                "detected_languages": [inferred_lang],
            }
        else:
            pref_canon = _canonical_language(preferred_lang) if preferred_lang else ""
            if pref_canon in LANG_KEYWORDS:
                orig_ev = {
                    "language": pref_canon,
                    "confidence": "high",
                    "evidence": "user_selected_language",
                    "is_multilingual": False,
                    "is_not_applicable": False,
                    "detected_languages": [pref_canon],
                }

    target_lang = "" if (orig_ev["is_multilingual"] or orig_ev["is_not_applicable"]) else orig_ev["language"]

    clean_movie = clean_album_name(raw_album)
    clean_norm_movie = normalize_music_str(clean_movie)
    clean_norm_title = normalize_music_str(clean_search_title)

    queries = []
    if target_lang and clean_movie and clean_norm_movie and (clean_norm_movie not in clean_norm_title):
        queries.append(f'{clean_search_title} {clean_movie} {target_lang}')
    if target_lang and primary_artist:
        queries.append(f'{clean_search_title} {primary_artist} {target_lang}')
    if target_lang:
        queries.append(f'{clean_search_title} {target_lang}')
    if clean_movie and clean_norm_movie and (clean_norm_movie not in clean_norm_title) and (clean_norm_title not in clean_norm_movie):
        queries.append(f'{clean_search_title} {clean_movie}')
    if primary_artist:
        queries.append(f'{clean_search_title} {primary_artist}')
    queries.append(clean_search_title)

    candidates = []
    seen_ids = set()
    target_meta = {
        "title": raw_title,
        "clean_title": clean_search_title,
        "artist": raw_artist,
        "album": raw_album,
        "dur_s": dur_s,
    }

    def has_confident_match() -> bool:
        # A title + artist match (tier 1-2) on JioSaavn is the best possible
        # result (320 kbps with language data), so the slower sources are skipped.
        for src, cand in candidates:
            ev = _evaluate_track_candidate(target_meta, orig_ev, src, cand)
            if ev["accepted"] and ev["tier"] <= 2:
                return True
        return False

    # 1. Search JioSaavn first for 320kbps audio + catalog language metadata
    confident = False
    for q in queries[:3]:
        try:
            s_res = online_search(q, n=5, type='songs')
            for item in s_res:
                if item.get('id') and item['id'] not in seen_ids:
                    seen_ids.add(item['id'])
                    candidates.append(('jiosaavn', item))
            if candidates and has_confident_match():
                confident = True
                break
            if len(candidates) >= 8:
                break
        except Exception:
            pass

    # 2. Search YouTube Music
    for q in ([] if confident else queries[:3]):
        try:
            yt_res = search_youtube_music(q, limit=3)
            for item in yt_res:
                if item.get('id') and item['id'] not in seen_ids:
                    seen_ids.add(item['id'])
                    candidates.append(('yt', item))
            if len(candidates) >= 12:
                break
        except Exception:
            pass

    # 3. Search Apple iTunes as safety net (language-qualified when known, evaluated with the same strict rules!)
    try:
        if confident:
            raise StopIteration
        it_query = f'{clean_search_title} {primary_artist} {target_lang}'.strip() if target_lang else (f'{clean_search_title} {primary_artist}'.strip() or clean_search_title)
        it_res = search_itunes(it_query, limit=2)
        for item in (it_res or []):
            if item.get('id') and item['id'] not in seen_ids:
                seen_ids.add(item['id'])
                candidates.append(('itunes', item))
    except Exception:
        pass

    accepted = []
    mismatch_cands = []
    for src, cand in candidates:
        ev = _evaluate_track_candidate(target_meta, orig_ev, src, cand)
        if ev["accepted"]:
            accepted.append((ev, src, cand))
        elif ev["language_mismatch"]:
            mismatch_cands.append((ev, src, cand))

    language_fallback = False
    if not accepted and orig_ev.get("evidence") == "user_selected_language":
        # The chosen language was only a guess for this song (its own language is
        # unknown). If no version in that language exists, play the original song
        # instead of leaving an empty placeholder.
        neutral_ev = {**orig_ev, "language": "", "confidence": "none", "detected_languages": []}
        for src, cand in candidates:
            ev = _evaluate_track_candidate(target_meta, neutral_ev, src, cand)
            if ev["accepted"]:
                accepted.append((ev, src, cand))
        if accepted:
            language_fallback = True
            mismatch_cands = []

    if accepted:
        accepted.sort(key=lambda x: x[0]["score"], reverse=True)
        best_ev, top_src, top_cand = accepted[0]
        res = dict(top_cand)
        resolved_title = top_cand.get('title', '') or raw_title
        resolved_artist = top_cand.get('artist', '') or raw_artist
        resolved_lang = best_ev["cand_ev"]["language"]

        # Verify against actual candidate metadata (never overwrite candidate title before verifying!)
        verification = verify_song_details(
            {
                'title': raw_title,
                'artist': raw_artist,
                'album': raw_album,
                'duration_seconds': dur_s,
                'language': orig_ev["language"],
                'explicit_language': t.get('explicit_language') or t.get('language') or ''
            },
            {
                'title': resolved_title,
                'artist': resolved_artist,
                'album': top_cand.get('album', ''),
                'duration_seconds': top_cand.get('duration_seconds') or 0,
                'language': resolved_lang,
                'explicit_language': top_cand.get('explicit_language') or top_cand.get('language') or ''
            },
            matched=True
        )

        res['title'] = resolved_title
        if raw_artist and not res.get('artist'):
            res['artist'] = raw_artist
        if raw_album and (not res.get('album') or res.get('album') == 'Unknown Album'):
            res['album'] = raw_album
        cand_cover = (res.get('cover_url') or '').strip()
        src_cover = (t.get('cover_url') or '').strip()
        has_real_cand_cover = bool(cand_cover and not cand_cover.startswith('/') and 'icon.png' not in cand_cover)
        is_playlist_mosaic = ('mosaic.scdn.co' in src_cover)
        if not has_real_cand_cover and src_cover and not src_cover.startswith('/') and not is_playlist_mosaic:
            res['cover_url'] = src_cover

        src_map = {'jiosaavn': 'Studio 320k', 'yt': 'YouTube Music HD', 'itunes': 'iTunes HD'}
        qual_map = {'jiosaavn': '320kbps', 'yt': 'HD', 'itunes': 'HD'}
        res['resolution_source'] = src_map.get(top_src, 'HD')
        res['audio_quality'] = qual_map.get(top_src, 'HD')
        res['matched'] = True
        res['match_tier'] = best_ev["tier"]
        res['match_score'] = round(best_ev["score"], 1)
        res['original_title'] = raw_title
        res['original_artist'] = raw_artist
        res['original_album'] = raw_album
        res['original_language'] = orig_ev["language"]
        res['resolved_title'] = resolved_title
        res['resolved_artist'] = resolved_artist
        res['resolved_language'] = resolved_lang
        res['language_confidence'] = verification['language_confidence']
        res['verification_status'] = verification['verification_status']
        res['language'] = verification['language']
        res['verified'] = verification['verified']
        res['verification'] = verification
        if language_fallback:
            res['language_fallback'] = True
            res['badge'] = 'Original language'
        return res

    # Some YouTube entries have the song and movie swapped ("Kaaki Sattai" by
    # "Kadhal Kan Kattudhe"). Try once the other way round before giving up.
    if (not t.get("_swapped") and not mismatch_cands and raw_artist and "," not in raw_artist
            and len(raw_artist) <= 40 and normalize_music_str(raw_artist) != normalize_music_str(clean_search_title)):
        swapped = resolve_track_to_song({**t, "title": raw_artist, "artist": clean_search_title, "_swapped": True},
                                        preferred_lang=preferred_lang)
        if swapped and swapped.get("matched"):
            swapped["original_title"] = raw_title
            swapped["original_artist"] = raw_artist
            return swapped

    # Tier 5: Unmatched (either language mismatch or no valid match found)
    is_lang_mismatch = bool(mismatch_cands)
    first_mismatch = mismatch_cands[0][2] if mismatch_cands else {}
    mismatch_ev = mismatch_cands[0][0]["cand_ev"] if mismatch_cands else {"language": ""}
    verification = verify_song_details(
        {
            'title': raw_title,
            'artist': raw_artist,
            'album': raw_album,
            'duration_seconds': dur_s,
            'language': orig_ev["language"],
            'explicit_language': t.get('explicit_language') or t.get('language') or ''
        },
        {
            'title': first_mismatch.get('title', ''),
            'artist': first_mismatch.get('artist', ''),
            'album': first_mismatch.get('album', ''),
            'duration_seconds': first_mismatch.get('duration_seconds') or 0,
            'language': mismatch_ev.get('language', ''),
            'language_mismatch': is_lang_mismatch
        },
        matched=False
    )
    fallback_id = 'trk_' + str(int(time.time() * 1000)) + '_' + str(abs(hash(raw_title)) % 10000)
    return {
        'id': fallback_id,
        'title': raw_title,
        'artist': raw_artist or 'Unknown Artist',
        'album': raw_album or 'Imported Playlist',
        'duration': format_duration(dur_s) if dur_s else '0:00',
        'duration_seconds': dur_s or 0,
        'cover_url': t.get('cover_url') or f'/api/cover/resolve?title={urllib.parse.quote(raw_title)}&artist={urllib.parse.quote(raw_artist or "")}',
        'stream_url': '',
        'badge': 'Mismatch' if is_lang_mismatch else 'Unmatched',
        'source': 'unmatched',
        'matched': False,
        'match_tier': 5,
        'match_score': 0,
        'audio_quality': 'Unmatched',
        'resolution_source': 'Unmatched (Language Mismatch)' if is_lang_mismatch else 'Unmatched',
        'original_title': raw_title,
        'original_artist': raw_artist,
        'original_album': raw_album,
        'original_language': orig_ev["language"],
        'resolved_title': '',
        'resolved_artist': '',
        'resolved_language': mismatch_ev.get('language', '') if is_lang_mismatch else '',
        'language_confidence': verification['language_confidence'],
        'verification_status': verification['verification_status'],
        'language': orig_ev["language"],
        'verified': False,
        'verification': verification
    }

def resolve_track_to_song_safely(track: dict, position: int = 0, preferred_lang: str = "") -> dict:
    """Isolates per-track resolver failures so one bad entry cannot abort a playlist import."""
    try:
        result = resolve_track_to_song(track, preferred_lang=preferred_lang)
    except Exception as exc:
        logger.exception("Playlist track resolution failed at position %s: %s", position, exc)
        result = None
    if result is None:
        result = make_unmatched_import_track(
            track, position=position, reason="Track resolution failed or returned no result."
        )
    result.setdefault("original_position", position or track.get("original_position") or None)
    return result


def build_import_match_report(songs: list):
    """Generates an accurate breakdown of matching, language verification statuses, audio quality, and source distribution."""
    total = len(songs)
    matched_songs = [s for s in songs if s.get('matched', s.get('resolution_source') not in ('Fallback', 'Unmatched', 'Unmatched (Language Mismatch)'))]
    matched = len(matched_songs)
    unmatched = total - matched

    studio = sum(1 for s in matched_songs if s.get('resolution_source') == 'Studio 320k')
    yt = sum(1 for s in matched_songs if s.get('resolution_source') == 'YouTube Music HD')
    itunes = sum(1 for s in matched_songs if s.get('resolution_source') == 'iTunes HD')
    fallback = unmatched
    accuracy = round((matched / total * 100)) if total > 0 else 100

    def _status_of(s):
        return (s.get('verification_status') or s.get('verification', {}).get('verification_status') or ('VERIFIED' if (s.get('verified') or s.get('verification', {}).get('verified')) else 'UNVERIFIED')).upper()

    language_verified = sum(1 for s in songs if _status_of(s) == 'VERIFIED')
    language_mismatches = sum(1 for s in songs if _status_of(s) == 'MISMATCH')
    unverified = sum(1 for s in songs if _status_of(s) == 'UNVERIFIED')
    multilingual = sum(1 for s in songs if _status_of(s) == 'MULTILINGUAL')
    not_applicable = sum(1 for s in songs if _status_of(s) == 'NOT_APPLICABLE')
    audio_quality_verified = sum(1 for s in matched_songs if s.get('audio_quality') in ('320kbps', 'HD') or s.get('resolution_source') in ('Studio 320k', 'YouTube Music HD', 'iTunes HD'))

    languages = []
    for s in songs:
        if _status_of(s) in ('VERIFIED', 'MULTILINGUAL'):
            l = s.get('resolved_language') or s.get('language') or s.get('verification', {}).get('language')
            if l and l not in ('universal', 'not_applicable'):
                l_titled = l.title()
                if l_titled not in languages:
                    languages.append(l_titled)
    lang_accuracy = round((language_verified / max(total, 1)) * 100) if total > 0 else 100

    return {
        "total": total,
        "matched": matched,
        "unmatched": unmatched,
        "language_verified": language_verified,
        "language_mismatches": language_mismatches,
        "unverified": unverified,
        "multilingual": multilingual,
        "not_applicable": not_applicable,
        "audio_quality_verified": audio_quality_verified,
        "studio_320k": studio,
        "yt_hd": yt,
        "itunes_hd": itunes,
        "fallback": fallback,
        "accuracy": accuracy,
        "verified_count": language_verified,
        "languages": languages,
        "language_accuracy": lang_accuracy,
        "details_verified": (language_verified > 0 and language_mismatches == 0 and unverified == 0)
    }

@app.api_route("/api/playlist/import", methods=["GET", "POST"])
def api_import_playlist(url: str, lang: str = ""):
    """Imports up to 500 source tracks, preserving order and retaining unmatched entries as placeholders."""
    if not url or not url.strip():
        raise HTTPException(status_code=400, detail="Missing playlist URL")
    
    parsed = parse_external_playlist_safely(url.strip())
    if not parsed:
        raise HTTPException(status_code=400, detail="Could not recognize playlist link. Please enter a valid Spotify, Apple Music, JioSaavn, or YouTube link.")
    if parsed.get("empty"):
        raise HTTPException(status_code=400, detail=EMPTY_PLAYLIST_MESSAGE)
        
    pref_lang = _canonical_language(lang) if lang and lang.strip().lower() not in ("auto", "all") else ""
    resolved_songs = parsed.get("resolved_songs")
    if resolved_songs is None:
        raw_tracks = parsed.get("tracks", [])[:500] # Extended up to 500 tracks
        with ThreadPoolExecutor(max_workers=14) as ex:
            results = list(ex.map(
                lambda pair: resolve_track_to_song_safely(pair[1], pair[0], preferred_lang=pref_lang),
                enumerate(raw_tracks, 1)
            ))
        resolved_songs = results
        
    report = build_import_match_report(resolved_songs)
    return {
        "success": True,
        "source_platform": parsed.get("platform"),
        "id": "custom_pl_" + str(int(time.time() * 1000)),
        "name": parsed.get("name") or "Imported Playlist",
        "description": parsed.get("description") or f"Imported from {parsed.get('platform')}",
        "cover_url": parsed.get("cover_url") or (resolved_songs[0].get("cover_url") if resolved_songs else ""),
        "created_at": int(time.time() * 1000),
        "track_count": len(resolved_songs),
        "match_report": report,
        "songs": resolved_songs
    }

@app.get("/api/playlist/import/stream")
async def api_import_playlist_stream(url: str, lang: str = ""):
    """Server-Sent Events endpoint streaming real-time per-track resolution progress and match reports."""
    if not url or not url.strip():
        raise HTTPException(status_code=400, detail="Missing playlist URL")
        
    pref_lang = _canonical_language(lang) if lang and lang.strip().lower() not in ("auto", "all") else ""
    parsed = await asyncio.to_thread(parse_external_playlist_safely, url.strip())
    if not parsed or parsed.get("empty"):
        message = EMPTY_PLAYLIST_MESSAGE if parsed else 'Could not recognize playlist link. Please enter a valid Spotify, Apple Music, JioSaavn, or YouTube link.'
        async def err_gen():
            yield f"data: {json.dumps({'type': 'error', 'message': message})}\n\n"
        return StreamingResponse(err_gen(), media_type="text/event-stream")

    resolved_songs_static = parsed.get("resolved_songs")
    raw_tracks = parsed.get("tracks", [])[:500]
    total_tracks = len(raw_tracks) if resolved_songs_static is None else len(resolved_songs_static)

    async def event_generator():
        yield f"data: {json.dumps({'type': 'start', 'name': parsed.get('name') or 'Imported Playlist', 'platform': parsed.get('platform'), 'total': total_tracks, 'cover_url': parsed.get('cover_url') or ''})}\n\n"

        # Fixed slots preserve source order even when workers finish out of order.
        resolved_list = [None] * total_tracks
        if resolved_songs_static is not None:
            for idx, song in enumerate(resolved_songs_static):
                resolved_list[idx] = song if song is not None else make_unmatched_import_track(
                    {}, position=idx + 1, reason="Source playlist returned an empty track record."
                )
                resolved_list[idx].setdefault("original_position", idx + 1)
                pct = round(((idx + 1) / max(total_tracks, 1)) * 100)
                s = resolved_list[idx]
                yield f"data: {json.dumps({'type': 'progress', 'current': idx + 1, 'total': total_tracks, 'position': idx + 1, 'song': s.get('title'), 'language': s.get('resolved_language') or s.get('language') or s.get('verification', {}).get('language'), 'verification_status': s.get('verification_status', 'UNVERIFIED'), 'verified': s.get('verified'), 'source': s.get('resolution_source', 'Unmatched'), 'percent': pct})}\n\n"
        elif raw_tracks:
            import asyncio
            loop = asyncio.get_running_loop()
            pool = ThreadPoolExecutor(max_workers=14)

            async def resolve_indexed(index, raw_track):
                result = await loop.run_in_executor(pool, resolve_track_to_song_safely, raw_track, index + 1, pref_lang)
                return index, result

            tasks = [
                asyncio.create_task(resolve_indexed(index, raw_track))
                for index, raw_track in enumerate(raw_tracks)
            ]
            done_count = 0
            try:
                for completed in asyncio.as_completed(tasks):
                    index, song = await completed
                    position = index + 1
                    if song is None:
                        song = make_unmatched_import_track(
                            raw_tracks[index], position=position,
                            reason="Resolver returned no result."
                        )
                    song.setdefault("original_position", position)
                    resolved_list[index] = song
                    done_count += 1
                    pct = round((done_count / max(total_tracks, 1)) * 100)
                    s_lang = song.get('resolved_language') or song.get('language') or song.get('verification', {}).get('language') or ''
                    s_ver = song.get('verified', False)
                    s_status = song.get('verification_status', 'UNVERIFIED')
                    yield f"data: {json.dumps({'type': 'progress', 'current': done_count, 'total': total_tracks, 'position': position, 'song': song.get('title', 'Track'), 'language': s_lang, 'verification_status': s_status, 'verified': s_ver, 'source': song.get('resolution_source', 'Unmatched'), 'percent': pct})}\n\n"
                    await asyncio.sleep(0.01)
            finally:
                pool.shutdown(wait=False, cancel_futures=True)

        # Defensive finalization: no source position is silently removed.
        for idx, song in enumerate(resolved_list):
            if song is None:
                raw_track = raw_tracks[idx] if idx < len(raw_tracks) else {}
                resolved_list[idx] = make_unmatched_import_track(
                    raw_track, position=idx + 1, reason="Track resolution did not complete."
                )
                resolved_list[idx].setdefault("original_position", idx + 1)

        report = build_import_match_report(resolved_list)
        playlist_obj = {
            "success": True,
            "source_platform": parsed.get("platform"),
            "id": "custom_pl_" + str(int(time.time() * 1000)),
            "name": parsed.get("name") or "Imported Playlist",
            "description": parsed.get("description") or f"Imported from {parsed.get('platform')}",
            "cover_url": parsed.get("cover_url") or (resolved_list[0].get("cover_url") if resolved_list else ""),
            "created_at": int(time.time() * 1000),
            "track_count": len(resolved_list),
            "match_report": report,
            "songs": resolved_list
        }
        yield f"data: {json.dumps({'type': 'complete', 'playlist': playlist_obj, 'match_report': report})}\n\n"

    return StreamingResponse(
        event_generator(),
        media_type="text/event-stream",
        headers={
            "Cache-Control": "no-cache",
            "Connection": "keep-alive",
            "X-Accel-Buffering": "no"
        }
    )

def parse_text_song_list(raw_text: str):
    """Parses plain text song lists copied from WhatsApp, Notes, Instagram, or documents into structured track dicts."""
    if not raw_text or not raw_text.strip():
        return []
    
    lines = raw_text.strip().splitlines()
    tracks = []
    seen = set()

    skip_patterns = [
        r'^(?:tracklist|playlist|songs?|my favorites?|top songs?|music list|queue)[:\s]*$',
        r'^(?:enjoy|listen|shared via|sent from|instagram|whatsapp|notes?)[:\s]*$',
        r'^[-=_*~]{3,}$'
    ]

    for line in lines:
        line_clean = line.strip()
        if not line_clean or len(line_clean) < 2:
            continue
        
        if any(re.match(p, line_clean, re.I) for p in skip_patterns):
            continue

        if re.search(r'\b(?:enjoy\b|thanks?\b|cheers\b|sent from\b|shared with\b)', line_clean, re.I):
            continue

        # Strip list numbering: "1. ", "01) ", "[1] ", "1 - "
        clean_entry = re.sub(r'^(?:\[?\d+[\.\)\-\]\:]\s*|\d+\s*-\s*|\*+\s+|\-+\s+|•+\s+|—+\s+|►+\s+|▶+\s+)', '', line_clean).strip()
        
        # Strip timestamps e.g. "03:45", "(3:20)", "[04:12]"
        clean_entry = re.sub(r'[\(\[]?\d{1,2}:\d{2}[\)\]]?', '', clean_entry).strip()

        # Strip URLs
        clean_entry = re.sub(r'https?://\S+', '', clean_entry).strip()

        if not clean_entry or len(clean_entry) < 2:
            continue

        title = clean_entry
        artist = ""

        # Pattern A: "Title - Artist" or "Artist - Title"
        if ' - ' in clean_entry:
            parts = [p.strip() for p in clean_entry.split(' - ', 1)]
            title = parts[0]
            artist = parts[1]
        elif ' by ' in clean_entry.lower():
            parts = re.split(r'\s+by\s+', clean_entry, flags=re.I, maxsplit=1)
            title = parts[0].strip()
            artist = parts[1].strip() if len(parts) > 1 else ""
        elif ' – ' in clean_entry: # en-dash
            parts = [p.strip() for p in clean_entry.split(' – ', 1)]
            title = parts[0]
            artist = parts[1]
        elif ' — ' in clean_entry: # em-dash
            parts = [p.strip() for p in clean_entry.split(' — ', 1)]
            title = parts[0]
            artist = parts[1]
        elif ' | ' in clean_entry:
            parts = [p.strip() for p in clean_entry.split(' | ', 1)]
            title = parts[0]
            artist = parts[1]

        title = title.strip('"\'')
        artist = artist.strip('"\'')

        k = f"{title.lower()}::{artist.lower()}"
        if k not in seen:
            seen.add(k)
            t_lang = detect_song_language(title=title, artist=artist)
            tracks.append({
                'title': title,
                'artist': artist,
                'album': '',
                'duration_seconds': 210,
                'language': t_lang
            })
            
    return tracks


@app.post("/api/playlist/import/text")
def api_import_playlist_text(req_data: dict):
    """Imports and resolves a plain text song list into a full 320kbps playlist."""
    name = req_data.get("name") or "Imported Song List"
    raw_text = req_data.get("text", "")
    raw_tracks = parse_text_song_list(raw_text)
    if not raw_tracks:
        raise HTTPException(status_code=400, detail="No recognizable songs found in the pasted text. Please enter song titles (e.g. '1. Song - Artist').")
    
    selected_tracks = raw_tracks[:500]
    with ThreadPoolExecutor(max_workers=14) as ex:
        resolved_songs = list(ex.map(
            lambda pair: resolve_track_to_song_safely(pair[1], pair[0]),
            enumerate(selected_tracks, 1)
        ))
    report = build_import_match_report(resolved_songs)
    
    final_name = name.strip() or "Imported Song List"
    return {
        "success": True,
        "source_platform": "Text List",
        "id": "custom_pl_" + str(int(time.time() * 1000)),
        "name": final_name,
        "description": f"Imported from Plain Text List ({len(resolved_songs)} tracks)",
        "cover_url": resolved_songs[0].get("cover_url") if resolved_songs else "",
        "created_at": int(time.time() * 1000),
        "track_count": len(resolved_songs),
        "match_report": report,
        "songs": resolved_songs
    }


@app.api_route("/api/playlist/import/text/stream", methods=["GET", "POST"])
async def api_import_playlist_text_stream(request: Request, name: str = "", text: str = ""):
    """Server-Sent Events endpoint streaming real-time resolution of plain text song lists."""
    req_name = name
    req_text = text
    if request.method == "POST":
        try:
            body = await request.json()
            if isinstance(body, dict):
                req_name = body.get("name") or req_name
                req_text = body.get("text") or req_text
        except Exception:
            pass

    raw_tracks = parse_text_song_list(req_text)
    if not raw_tracks:
        async def err_gen():
            yield f"data: {json.dumps({'type': 'error', 'message': 'No recognizable songs found in text. Please enter song titles (e.g. 1. Song - Artist)'})}\n\n"
        return StreamingResponse(err_gen(), media_type="text/event-stream")

    final_name = req_name.strip() or "Imported Song List"
    total_tracks = len(raw_tracks[:500])

    async def event_generator():
        yield f"data: {json.dumps({'type': 'start', 'name': final_name, 'platform': 'Text List', 'total': total_tracks})}\n\n"
        import asyncio
        loop = asyncio.get_event_loop()
        pool = ThreadPoolExecutor(max_workers=14)
        # Songs arrive in any order; the slot keeps each one at its place in the list
        slots = [None] * total_tracks

        def resolve_slot(i, track):
            slots[i] = resolve_track_to_song_safely(track, i + 1)
            return slots[i]

        futures = [loop.run_in_executor(pool, resolve_slot, i, t) for i, t in enumerate(raw_tracks[:500])]

        done_count = 0
        for fut in asyncio.as_completed(futures):
            song = await fut
            done_count += 1
            pct = round((done_count / max(total_tracks, 1)) * 100)
            title = song.get('title') if song else 'Track'
            source = song.get('resolution_source', 'Studio 320k') if song else 'Unknown'
            yield f"data: {json.dumps({'type': 'progress', 'current': done_count, 'total': total_tracks, 'song': title, 'source': source, 'percent': pct})}\n\n"
            await asyncio.sleep(0.01)

        pool.shutdown(wait=False)
        resolved_list = [song for song in slots if song]
        report = build_import_match_report(resolved_list)
        playlist_obj = {
            "success": True,
            "source_platform": "Text List",
            "id": "custom_pl_" + str(int(time.time() * 1000)),
            "name": final_name,
            "description": f"Imported from Plain Text List ({len(resolved_list)} songs)",
            "cover_url": resolved_list[0].get("cover_url") if resolved_list else "",
            "created_at": int(time.time() * 1000),
            "track_count": len(resolved_list),
            "match_report": report,
            "songs": resolved_list
        }
        yield f"data: {json.dumps({'type': 'complete', 'playlist': playlist_obj, 'match_report': report})}\n\n"

    return StreamingResponse(
        event_generator(),
        media_type="text/event-stream",
        headers={
            "Cache-Control": "no-cache",
            "Connection": "keep-alive",
            "X-Accel-Buffering": "no"
        }
    )


@app.get("/api/qr")
@app.head("/api/qr")
def api_generate_qr(text: str):
    """Generates a high-resolution PNG QR code locally without any third-party external dependencies."""
    if not text:
        raise HTTPException(status_code=400, detail="Missing text parameter")
    try:
        import qrcode
        qr = qrcode.QRCode(box_size=8, border=2)
        qr.add_data(text)
        qr.make(fit=True)
        img = qr.make_image(fill_color="black", back_color="white")
        buf = io.BytesIO()
        img.save(buf, format="PNG")
        buf.seek(0)
        return Response(content=buf.getvalue(), media_type="image/png")
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))

@app.get("/install")
@app.head("/install")
@app.get("/download")
@app.head("/download")
def install_page():
    install_file = os.path.join(STATIC_DIR, "install.html")
    if os.path.exists(install_file):
        return FileResponse(install_file, media_type="text/html")
    return HTMLResponse("<h1>Install Musiqora</h1><a href='/Musiqora.apk'>Download APK</a>")

@app.get("/api/placeholder/{width}/{height}")
@app.head("/api/placeholder/{width}/{height}")
def get_placeholder_image(width: int, height: int):
    svg = f'''<svg xmlns="http://www.w3.org/2000/svg" width="{width}" height="{height}" viewBox="0 0 {width} {height}">
        <rect width="100%" height="100%" fill="#1e1e2e"/>
        <text x="50%" y="50%" fill="#6b7280" font-family="sans-serif" font-size="12" text-anchor="middle" dominant-baseline="middle">Musiqora</text>
    </svg>'''
    return Response(content=svg, media_type="image/svg+xml")

@app.get("/favicon.ico")
@app.head("/favicon.ico")
def get_favicon():
    fav = os.path.join(STATIC_DIR, "icon.png")
    if os.path.exists(fav):
        return FileResponse(fav, media_type="image/png")
    return Response(status_code=204)

@app.get("/download-apk")
@app.head("/download-apk")
@app.get("/apk")
@app.head("/apk")
@app.get("/Musiqora.apk")
@app.head("/Musiqora.apk")
@app.get("/musiqora.apk")
@app.head("/musiqora.apk")
@app.get("/Musiqora")
@app.head("/Musiqora")
@app.get("/musiqora")
@app.head("/musiqora")
@app.get("/app")
@app.head("/app")
@app.get("/SpotifyFamily.apk")
@app.head("/SpotifyFamily.apk")
def download_apk():
    build_apk = os.path.join(BASE_DIR, "android_project", "app", "build", "outputs", "apk", "release", "app-release.apk")
    if os.path.exists(build_apk):
        return FileResponse(
            path=build_apk,
            filename="Musiqora.apk",
            media_type="application/vnd.android.package-archive"
        )
    # downloads/ holds the released app; it's the only copy that reaches the live server
    for name in ["downloads/musiqora-android.apk", "Musiqora.apk", "SpotifyFamily.apk", "SpotifyOffline.apk"]:
        apk_path = os.path.join(BASE_DIR, name)
        if os.path.exists(apk_path):
            return FileResponse(
                path=apk_path,
                filename="Musiqora.apk",
                media_type="application/vnd.android.package-archive"
            )
    raise HTTPException(status_code=404, detail="APK not found")

@app.get("/qr")
@app.head("/qr")
def show_apk_qr():
    qr_html = os.path.join(STATIC_DIR, "qr.html")
    if os.path.exists(qr_html):
        return FileResponse(qr_html, media_type="text/html")
    raise HTTPException(status_code=404, detail="QR page not found")
# ==========================================
# MUSIQORA AUTHENTICATION & CLOUD SYNC ENGINE
# ==========================================
AUTH_DB_PATH = os.path.join(DATA_DIR, "musiqora_auth.db")
PREFERENCES_JSON_PATH = os.path.join(DATA_DIR, "musiqora_preferences.json")

def _read_preferences_file() -> Dict[str, Any]:
    try:
        if os.path.exists(PREFERENCES_JSON_PATH):
            with open(PREFERENCES_JSON_PATH, "r", encoding="utf-8") as f:
                data = json.load(f)
                return data if isinstance(data, dict) else {}
    except Exception as e:
        logger.warning(f"Could not read preference JSON: {e}")
    return {}

def import_legacy_preferences_file():
    """One-time move of musiqora_preferences.json into the database.
    The file is renamed to .imported afterwards, so it is kept but not read again."""
    store = _read_preferences_file()
    if not store:
        return
    try:
        conn = get_db_connection()
        c = conn.cursor()
        for uid, profile in store.items():
            if isinstance(profile, dict):
                c.execute(
                    "INSERT INTO user_preferences (user_id, data) VALUES (?, ?) ON CONFLICT(user_id) DO NOTHING",
                    (str(uid), json.dumps(profile, ensure_ascii=False)),
                )
        conn.commit()
        conn.close()
        os.replace(PREFERENCES_JSON_PATH, PREFERENCES_JSON_PATH + ".imported")
        logger.info(f"Imported preferences for {len(store)} users into the database.")
    except Exception as e:
        logger.warning(f"Preference import failed (file left in place): {e}")

def load_user_preferences(user_id: int) -> Dict[str, Any]:
    profile = None
    try:
        conn = get_db_connection()
        c = conn.cursor()
        c.execute("SELECT data FROM user_preferences WHERE user_id = ?", (str(user_id),))
        row = c.fetchone()
        conn.close()
        if row:
            profile = json.loads(row[0] or "{}")
    except Exception as e:
        logger.warning(f"Could not load preferences: {e}")
    if not isinstance(profile, dict):
        return {"languages": [], "moods": [], "artists": [], "updatedAt": None}
    return {
        "languages": profile.get("languages") if isinstance(profile.get("languages"), list) else [],
        "moods": profile.get("moods") if isinstance(profile.get("moods"), list) else [],
        "artists": profile.get("artists") if isinstance(profile.get("artists"), list) else [],
        "updatedAt": profile.get("updatedAt")
    }

def save_user_preferences(user_id: int, profile: Dict[str, Any]) -> Dict[str, Any]:
    clean_languages = [str(v).strip() for v in profile.get("languages", []) if str(v).strip()]
    clean_moods = [str(v).strip() for v in profile.get("moods", []) if str(v).strip()]
    clean_artists = [str(v).strip() for v in profile.get("artists", []) if str(v).strip()]
    saved = {
        "languages": list(dict.fromkeys(clean_languages)),
        "moods": list(dict.fromkeys(clean_moods)),
        "artists": list(dict.fromkeys(clean_artists)),
        "updatedAt": int(time.time() * 1000)
    }
    conn = get_db_connection()
    c = conn.cursor()
    c.execute(
        """INSERT INTO user_preferences (user_id, data, updated_at) VALUES (?, ?, CURRENT_TIMESTAMP)
           ON CONFLICT(user_id) DO UPDATE SET data = excluded.data, updated_at = CURRENT_TIMESTAMP""",
        (str(user_id), json.dumps(saved, ensure_ascii=False)),
    )
    conn.commit()
    conn.close()
    RECO_LRU_CACHE.clear()
    return saved

AUTH_RATE_LIMITS: Dict[str, List[float]] = {}
AUTH_RATE_LOCK = threading.Lock()

def _client_ip(request: Request) -> str:
    """The visitor's address. On Render every request arrives from its proxy, so without this all
    visitors would share one limit. Elsewhere these headers can be faked, so they're ignored."""
    if os.environ.get("RENDER"):
        real = request.headers.get("cf-connecting-ip") or request.headers.get("x-forwarded-for", "").split(",")[0]
        if real.strip():
            return real.strip()[:64]
    return request.client.host if request.client else "127.0.0.1"

def check_auth_rate_limit(request: Request, max_requests: int = 20, window_sec: int = 60, bucket: str = ""):
    client_ip = _client_ip(request)
    key = f"{bucket}:{client_ip}" if bucket else client_ip
    now = time.time()
    with AUTH_RATE_LOCK:
        if len(AUTH_RATE_LIMITS) > 5000:  # forget visitors who left long ago
            for old in [k for k, v in AUTH_RATE_LIMITS.items() if not v or now - v[-1] > 3600]:
                AUTH_RATE_LIMITS.pop(old, None)
        timestamps = AUTH_RATE_LIMITS.setdefault(key, [])
        AUTH_RATE_LIMITS[key] = [t for t in timestamps if now - t < window_sec]
        if len(AUTH_RATE_LIMITS[key]) >= max_requests:
            raise HTTPException(status_code=429, detail="Too many attempts. Please wait a minute before trying again.")
        AUTH_RATE_LIMITS[key].append(now)

# Failed password attempts per account. The per-address limit above isn't enough on its own:
# an attacker can use many addresses, and behind a proxy everyone can share one.
MAX_LOGIN_FAILURES = 10
LOGIN_FAILURE_WINDOW_SEC = 900
LOGIN_FAILURES = {}

# ---------------------------------------------------------------------------
# Email codes (optional)
#
# With BREVO_API_KEY and MUSIQORA_MAIL_FROM set, a new account needs a 6-digit code
# sent to its address, and forgotten passwords can be reset by email. Without them,
# everything works as before and no email is ever sent. Mail goes over HTTPS because
# hosts such as Render's free plan block SMTP.
# ---------------------------------------------------------------------------
EMAIL_CODE_TTL_SEC = 900
EMAIL_CODE_TRIES = 5
EMAIL_RESEND_SEC = 60
EMAILS_PER_HOUR = 5
EMAIL_CODES: Dict[str, dict] = {}
EMAILS_SENT: Dict[str, List[float]] = {}

def mail_enabled() -> bool:
    return bool(os.environ.get("BREVO_API_KEY", "").strip() and os.environ.get("MUSIQORA_MAIL_FROM", "").strip())

def send_email(to: str, subject: str, text: str) -> bool:
    body = {
        "sender": {"name": "Musiqora", "email": os.environ["MUSIQORA_MAIL_FROM"].strip()},
        "to": [{"email": to}], "subject": subject, "textContent": text,
    }
    req = urllib.request.Request(
        "https://api.brevo.com/v3/smtp/email", data=json.dumps(body).encode(), method="POST",
        headers={"api-key": os.environ["BREVO_API_KEY"].strip(), "Content-Type": "application/json", "Accept": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=15) as resp:
            return 200 <= resp.status < 300
    except Exception as e:
        logger.error("Sending email failed: %s", e)  # never log the address or the text
        return False

def _may_email(address: str) -> bool:
    """At most one message a minute and a few an hour to one address."""
    now = time.time()
    with AUTH_RATE_LOCK:
        for key in [k for k, v in EMAILS_SENT.items() if now - v[-1] > 3600]:
            EMAILS_SENT.pop(key, None)
        sent = [t for t in EMAILS_SENT.get(address, []) if now - t < 3600]
        if len(sent) >= EMAILS_PER_HOUR or (sent and now - sent[-1] < EMAIL_RESEND_SEC):
            return False
        EMAILS_SENT[address] = sent + [now]
        return True

def email_code_problem(email: str, code: str) -> Optional[JSONResponse]:
    """None if this address may get an account now, else the answer to send back."""
    if not mail_enabled():
        return None
    def ask(detail):
        return JSONResponse({"success": False, "needs_code": True, "detail": detail})
    now = time.time()
    if code:
        with AUTH_RATE_LOCK:
            entry = EMAIL_CODES.get(email)
            if not entry or now > entry["expires"] or entry["tries"] >= EMAIL_CODE_TRIES:
                EMAIL_CODES.pop(email, None)
                return ask("That code has expired. Ask for a new one.")
            entry["tries"] += 1
            if not hmac.compare_digest(code.encode(), entry["code"].encode()):
                return ask("That code isn't right. Check the email and try again.")
            return None  # stays valid until the account exists, in case creating it fails
    if not _may_email(email):
        return ask("We already sent a code. Check your email, or wait a minute to ask for another.")
    new_code = f"{secrets.randbelow(10 ** 6):06d}"
    with AUTH_RATE_LOCK:
        for key in [k for k, v in EMAIL_CODES.items() if now > v["expires"]]:
            EMAIL_CODES.pop(key, None)
        EMAIL_CODES[email] = {"code": new_code, "expires": now + EMAIL_CODE_TTL_SEC, "tries": 0}
    sent = send_email(
        email, f"{new_code} is your Musiqora code",
        f"Your Musiqora code is {new_code}\n\nIt works for 15 minutes. If you didn't ask for it, ignore this email.")
    if not sent:
        with AUTH_RATE_LOCK:
            EMAIL_CODES.pop(email, None)
            EMAILS_SENT.pop(email, None)
        raise HTTPException(status_code=502, detail="We couldn't send the email. Check the address and try again.")
    return ask(f"We sent a 6-digit code to {email}.")

def _recent_login_failures(account: str) -> list:
    now = time.time()
    recent = [t for t in LOGIN_FAILURES.get(account, []) if now - t < LOGIN_FAILURE_WINDOW_SEC]
    if recent:
        LOGIN_FAILURES[account] = recent
    else:
        LOGIN_FAILURES.pop(account, None)
    return recent

def start_login_attempt(account: str):
    """Counts the attempt before the password is checked, so many guesses sent at once can't
    all slip past the limit. forget_login_attempt() takes it back when the password was right."""
    with AUTH_RATE_LOCK:
        if len(_recent_login_failures(account)) >= MAX_LOGIN_FAILURES:
            raise HTTPException(status_code=429, detail="Too many wrong attempts for this account. Please try again in 15 minutes.")
        if len(LOGIN_FAILURES) > 5000:
            for key in list(LOGIN_FAILURES):
                _recent_login_failures(key)
        LOGIN_FAILURES.setdefault(account, []).append(time.time())

def forget_login_attempt(account: str):
    with AUTH_RATE_LOCK:
        if LOGIN_FAILURES.get(account):
            LOGIN_FAILURES[account].pop()

def google_client_ids() -> set:
    """Google OAuth client IDs that belong to Musiqora (comma separated in MUSIQORA_GOOGLE_CLIENT_IDS)."""
    return {c.strip() for c in os.environ.get("MUSIQORA_GOOGLE_CLIENT_IDS", "").split(",") if c.strip()}

def verify_google_id_token(id_token_str: str) -> Optional[dict]:
    """Verifies a Google OAuth ID token using Google's official public tokeninfo endpoint."""
    if not id_token_str or len(id_token_str) < 20:
        return None
    client_ids = google_client_ids()
    if not client_ids:
        logger.warning("Google sign-in refused: MUSIQORA_GOOGLE_CLIENT_IDS is not set")
        return None
    try:
        url = f"https://oauth2.googleapis.com/tokeninfo?id_token={urllib.parse.quote(id_token_str)}"
        req = urllib.request.Request(url, headers={"User-Agent": "Musiqora-Server/2.0"})
        with urllib.request.urlopen(req, timeout=5) as resp:
            if resp.status == 200:
                data = json.loads(resp.read().decode('utf-8'))
                # The token must have been issued for this app. Without this check, any other
                # site the person signs in to with Google could use their token here.
                if data.get("aud") in client_ids and str(data.get("email_verified", "")).lower() in ["true", "1"]:
                    return data
    except Exception as e:
        logger.warning(f"Google ID token verification notice: {e}")
    return None

def utcnow_naive() -> datetime:
    """Current UTC time without tzinfo, matching how session expiry is stored in the DB."""
    return datetime.now(timezone.utc).replace(tzinfo=None)

SESSION_DAYS = 30
SESSION_RENEW_WITHIN_DAYS = 20

def create_user_session(cursor, user_id: int, days_valid: int = SESSION_DAYS) -> str:
    token = secrets.token_hex(32)
    expires_at = (utcnow_naive() + timedelta(days=days_valid)).isoformat()
    cursor.execute("INSERT INTO sessions (token, user_id, expires_at) VALUES (?, ?, ?)", (token, user_id, expires_at))
    return token

def get_db_connection():
    """PostgreSQL if DATABASE_URL is set (see db.py), otherwise the SQLite file at AUTH_DB_PATH."""
    return db.connect(AUTH_DB_PATH)

def normalize_playlist(pl: dict) -> dict:
    if not isinstance(pl, dict):
        return None
    p = dict(pl)
    pid = str(p.get("id") or "").strip()
    if not pid:
        return None
    p["id"] = pid
    p["name"] = p.get("name") or p.get("title") or "My Playlist"
    p["title"] = p["name"]
    p["description"] = p.get("description") or "Custom Musiqora Playlist"
    p["cover_url"] = p.get("cover_url") or ""
    p["creator"] = p.get("creator") or "You"
    
    # Normalize tracks/songs
    songs = p.get("songs")
    if not isinstance(songs, list):
        songs = p.get("tracks")
    if not isinstance(songs, list):
        songs = []
    
    clean_songs = []
    for s in songs:
        if isinstance(s, dict) and (s.get("id") or s.get("title")):
            clean_songs.append(dict(s))
    p["songs"] = clean_songs
    p["track_count"] = len(clean_songs)
    
    if not p["cover_url"] and clean_songs and clean_songs[0].get("cover_url"):
        p["cover_url"] = clean_songs[0]["cover_url"]
        
    c_time = p.get("createdAt") or p.get("created_at") or int(time.time() * 1000)
    u_time = p.get("updatedAt") or p.get("updated_at") or c_time
    try:
        p["createdAt"] = int(c_time)
    except Exception:
        p["createdAt"] = int(time.time() * 1000)
    try:
        p["updatedAt"] = int(u_time)
    except Exception:
        p["updatedAt"] = p["createdAt"]
        
    return p

def combine_playlist_edits(base_ids: list, cloud_songs: list, client_songs: list) -> list:
    """Both sides edited a playlist since the phone last synced: keep every addition and every removal."""
    base = {str(x) for x in base_ids}
    cloud_ids = {str(s.get("id") or "") for s in cloud_songs}
    client_ids = {str(s.get("id") or "") for s in client_songs}
    kept = [s for s in client_songs
            if not s.get("id") or str(s["id"]) in cloud_ids or str(s["id"]) not in base]
    added_elsewhere = [s for s in cloud_songs
                       if s.get("id") and str(s["id"]) not in client_ids and str(s["id"]) not in base]
    return kept + added_elsewhere


LIKED_TRACK_FIELDS = ("id", "raw_id", "title", "artist", "album", "cover_url", "stream_url", "duration",
                      "duration_seconds", "language", "source", "badge")
MAX_UNLIKED_KEPT = 2000

def liked_track_details(track) -> Optional[dict]:
    """The few fields another phone needs to show and play a liked song."""
    if not isinstance(track, dict) or not track.get("id") or not track.get("title"):
        return None
    out = {k: track[k] for k in LIKED_TRACK_FIELDS if isinstance(track.get(k), (str, int, float))}
    out["id"] = str(track["id"])
    if str(out.get("stream_url", "")).startswith(("blob:", "/api/offline/")):
        out.pop("stream_url")  # a file on that phone only
    return {k: v[:2000] if isinstance(v, str) else v for k, v in out.items()}


def load_like_state(cursor, user_id) -> Tuple[list, dict]:
    """(ids unliked on any device, details of liked songs)"""
    cursor.execute("SELECT unliked_songs, liked_tracks FROM user_library WHERE user_id = ?", (user_id,))
    row = cursor.fetchone()
    unliked, tracks = [], {}
    if row:
        try: unliked = [str(x) for x in json.loads(row[0] or "[]") if x]
        except Exception: pass
        try: tracks = json.loads(row[1] or "{}")
        except Exception: pass
    return unliked, tracks if isinstance(tracks, dict) else {}


def save_like_state(cursor, user_id, unliked: list, tracks: dict, liked: list) -> dict:
    """Stores both and returns them as the app receives them. The user_library row must exist."""
    liked_ids = {str(x) for x in liked}
    unliked = [x for x in dict.fromkeys(unliked) if x not in liked_ids][-MAX_UNLIKED_KEPT:]
    tracks = {k: v for k, v in tracks.items() if k in liked_ids}
    cursor.execute("UPDATE user_library SET unliked_songs = ?, liked_tracks = ? WHERE user_id = ?",
                   (json.dumps(unliked), json.dumps(tracks), user_id))
    return {"unliked_songs": unliked, "liked_tracks": tracks}


def merge_custom_playlists(cloud_playlists: list, client_playlists: list, deleted_playlist_ids: set = None,
                           bases: dict = None) -> list:
    """Accurately synchronizes custom playlists across devices:
    - Preserves client playlist sequence.
    - Preserves exact song sequence, added tracks, removed tracks, and reordered tracks.
    - Filters out deleted playlists and unliked tracks.
    - Preserves custom cover, name, description, and metadata."""
    if deleted_playlist_ids is None:
        deleted_playlist_ids = set()
    else:
        deleted_playlist_ids = set(str(x) for x in deleted_playlist_ids)
        
    cloud_map = OrderedDict()
    for pl in (cloud_playlists or []):
        norm = normalize_playlist(pl)
        if norm and norm["id"] not in deleted_playlist_ids:
            cloud_map[norm["id"]] = norm
            
    client_map = OrderedDict()
    for pl in (client_playlists or []):
        norm = normalize_playlist(pl)
        if norm and norm["id"] not in deleted_playlist_ids:
            client_map[norm["id"]] = norm
            
    result_map = OrderedDict()
    
    # 1. Process client playlists first (preserves client's explicit playlist sequence)
    for pid, c_pl in client_map.items():
        if pid not in cloud_map:
            result_map[pid] = c_pl
        else:
            e_pl = cloud_map[pid]
            c_time = c_pl.get("updatedAt", 0)
            e_time = e_pl.get("updatedAt", 0)

            # Song ids this phone had at its last sync, sent only for playlists it has edited since
            base = (bases or {}).get(pid)
            if isinstance(base, list) and [str(x) for x in base] != [str(s.get("id") or "") for s in e_pl["songs"]]:
                merged = dict(c_pl if c_time >= e_time else e_pl)
                merged["songs"] = combine_playlist_edits(base, e_pl["songs"], c_pl["songs"])
                merged["track_count"] = len(merged["songs"])
                merged["updatedAt"] = max(int(time.time() * 1000), c_time, e_time)
                result_map[pid] = merged
            elif c_time >= e_time:
                # Client is newer or equal: client's track order and tracklist takes full precedence!
                merged = dict(c_pl)
                if not merged.get("cover_url") and e_pl.get("cover_url"):
                    merged["cover_url"] = e_pl["cover_url"]
                if (not merged.get("description") or merged.get("description") == "Custom Musiqora Playlist") and e_pl.get("description"):
                    merged["description"] = e_pl["description"]
                result_map[pid] = merged
            else:
                # Cloud is strictly newer: cloud version takes precedence
                result_map[pid] = e_pl

    # 2. Append any cloud playlists that client doesn't have yet (e.g. from another device)
    for pid, e_pl in cloud_map.items():
        if pid not in result_map:
            result_map[pid] = e_pl
            
    return list(result_map.values())

def init_auth_db():
    try:
        conn = get_db_connection()
        db.init_schema(conn)
        conn.close()
    except Exception as e:
        logger.error(f"Database init failed: {e}")
        print(f"Auth DB Init Warning: {e}")
        return
    import_legacy_preferences_file()

init_auth_db()

import hmac

# Applies to new accounts and password changes; existing shorter passwords still log in.
MIN_PASSWORD_LENGTH = 8

def hash_pw(password: str, salt: str = None) -> tuple:
    if not salt:
        salt = secrets.token_hex(16)
    dk = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), salt.encode("utf-8"), 100000)
    return "pbkdf2$" + dk.hex(), salt

def verify_pw(password: str, stored_hash: str, salt: str) -> bool:
    if not stored_hash or not salt:
        return False
    if stored_hash.startswith("pbkdf2$"):
        dk = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), salt.encode("utf-8"), 100000)
        return hmac.compare_digest("pbkdf2$" + dk.hex(), stored_hash)
    legacy = hashlib.sha256((password + salt).encode("utf-8")).hexdigest()
    return hmac.compare_digest(legacy, stored_hash)

def get_current_user_from_request(request: Request) -> Optional[dict]:
    token = None
    auth_header = request.headers.get("Authorization")
    if auth_header and auth_header.startswith("Bearer "):
        token = auth_header.split(" ")[1].strip()
    # Tokens are not accepted in the URL: URLs end up in logs and browser history.
    if not token:
        return None
        
    try:
        conn = get_db_connection()
        c = conn.cursor()
        c.execute('''
            SELECT u.id, u.username, u.email, u.display_name, u.avatar_url, u.tier, u.created_at, s.expires_at, u.auth_provider
            FROM sessions s
            JOIN users u ON s.user_id = u.id
            WHERE s.token = ?
        ''', (token,))
        row = c.fetchone()
        if row:
            expires_at_str = row[7]
            if expires_at_str:
                try:
                    exp_dt = datetime.fromisoformat(str(expires_at_str))
                    now = utcnow_naive()
                    if now > exp_dt:
                        c.execute("DELETE FROM sessions WHERE token = ?", (token,))
                        conn.commit()
                        conn.close()
                        return None
                    # Keep sign-ins that are in use alive: anyone who opens the app at
                    # least once a month stays signed in.
                    if exp_dt - now < timedelta(days=SESSION_RENEW_WITHIN_DAYS):
                        new_exp = (now + timedelta(days=SESSION_DAYS)).isoformat()
                        c.execute("UPDATE sessions SET expires_at = ? WHERE token = ?", (new_exp, token))
                        conn.commit()
                except Exception:
                    pass
            conn.close()
            return {
                "id": row[0],
                "username": row[1],
                "email": row[2],
                "display_name": row[3] or row[1],
                "avatar_url": row[4] or "",
                "tier": row[5] or "VIP Hi-Fi",
                "created_at": row[6],
                "has_password": row[8] == "password"
            }
        conn.close()
    except Exception:
        pass
    return None

@app.post("/api/auth/register")
def auth_register(request: Request, body: JsonBody = Depends(read_json_body)):
    check_auth_rate_limit(request)
    try:
        data = body.json()
    except Exception:
        raise HTTPException(status_code=400, detail="Invalid JSON payload")
        
    username = str(data.get("username", "")).strip().lower()
    email = str(data.get("email", "")).strip().lower()
    password = str(data.get("password", "")).strip()
    display_name = str(data.get("display_name", "")).strip() or username
    
    if len(username) < 3:
        raise HTTPException(status_code=400, detail="Username must be at least 3 characters")
    if "@" in username and username != email:
        # Someone else's email as a username would catch that person's sign-ins
        raise HTTPException(status_code=400, detail="Username can't contain @")
    if len(password) < MIN_PASSWORD_LENGTH:
        raise HTTPException(status_code=400, detail=f"Password must be at least {MIN_PASSWORD_LENGTH} characters")
    if not email or "@" not in email:
        raise HTTPException(status_code=400, detail="Please provide a valid email address")
        
    try:
        conn = get_db_connection()
        c = conn.cursor()
        
        c.execute("SELECT id FROM users WHERE username = ? OR email = ?", (username, email))
        if c.fetchone():
            conn.close()
            raise HTTPException(status_code=409, detail="Username or email already in use")

        problem = email_code_problem(email, str(data.get("email_code", "")).strip())
        if problem:
            conn.close()
            return problem
            
        hashed, salt = hash_pw(password)
        c.execute('''
            INSERT INTO users (username, email, password_hash, salt, display_name, auth_provider)
            VALUES (?, ?, ?, ?, ?, 'password')
            RETURNING id
        ''', (username, email, hashed, salt, display_name))
        user_id = c.fetchone()[0]
        
        token = create_user_session(c, user_id)
        conn.commit()
        conn.close()
        EMAIL_CODES.pop(email, None)
        
        return {
            "success": True,
            "message": "Account created successfully",
            "token": token,
            "user": {
                "id": user_id,
                "username": username,
                "email": email,
                "display_name": display_name,
                "avatar_url": "",
                "tier": "VIP Hi-Fi",
                "has_password": True
            }
        }
    except HTTPException:
        raise
    except Exception as e:
        if type(e).__name__ in ("IntegrityError", "UniqueViolation"):  # someone else was a moment faster
            raise HTTPException(status_code=409, detail="Username or email already in use")
        logger.exception("Registration failed")
        raise HTTPException(status_code=500, detail="Registration failed. Please try again.")

@app.post("/api/auth/login")
def auth_login(request: Request, body: JsonBody = Depends(read_json_body)):
    check_auth_rate_limit(request)
    try:
        data = body.json()
    except Exception:
        raise HTTPException(status_code=400, detail="Invalid JSON payload")
        
    identifier = str(data.get("identifier", "")).strip().lower()
    password = str(data.get("password", "")).strip()
    
    if not identifier or not password:
        raise HTTPException(status_code=400, detail="Username/email and password required")

    try:
        conn = get_db_connection()
        c = conn.cursor()
        c.execute('''
            SELECT id, username, email, password_hash, salt, display_name, avatar_url, tier
            FROM users
            WHERE username = ? OR email = ?
            ORDER BY CASE WHEN email = ? THEN 0 ELSE 1 END
        ''', (identifier, identifier, identifier))
        row = c.fetchone()
        
        # Count by account, so trying the username and then the email doesn't double the allowance.
        account = str(row[2] or row[1]).lower() if row else identifier
        try:
            start_login_attempt(account)
        except HTTPException:
            conn.close()
            raise
        # One message for both cases, so the form doesn't reveal which accounts exist.
        if not row or not verify_pw(password, row[3], row[4]):
            conn.close()
            raise HTTPException(status_code=401, detail="Incorrect username/email or password.")

        forget_login_attempt(account)
        user_id, username, email, pw_hash, salt, display_name, avatar_url, tier = row

        if not pw_hash.startswith("pbkdf2$"):
            new_h, new_s = hash_pw(password)
            c.execute("UPDATE users SET password_hash = ?, salt = ? WHERE id = ?", (new_h, new_s, user_id))
            
        token = create_user_session(c, user_id)
        conn.commit()
        conn.close()
        
        return {
            "success": True,
            "message": f"Welcome back, {display_name or username}!",
            "token": token,
            "user": {
                "id": user_id,
                "username": username,
                "email": email,
                "display_name": display_name or username,
                "avatar_url": avatar_url or "",
                "tier": tier or "VIP Hi-Fi",
                "has_password": True
            }
        }
    except HTTPException:
        raise
    except Exception:
        logger.exception("Login failed")
        raise HTTPException(status_code=500, detail="Sign-in failed. Please try again.")

@app.post("/api/auth/gmail")
def auth_gmail(request: Request, body: JsonBody = Depends(read_json_body)):
    check_auth_rate_limit(request)
    try:
        data = body.json()
    except Exception:
        raise HTTPException(status_code=400, detail="Invalid JSON payload")
        
    email = str(data.get("email", "")).strip().lower()
    name = str(data.get("name", "")).strip()
    google_id_token = str(data.get("id_token") or data.get("google_id_token") or "").strip()
    password = str(data.get("password", "")).strip()
    
    if not email or "@" not in email:
        raise HTTPException(status_code=400, detail="Please provide a valid Gmail / Email address")
        
    if google_id_token:
        google_user = verify_google_id_token(google_id_token)
        if not google_user:
            raise HTTPException(status_code=401, detail="Google authentication failed: Invalid or expired ID token.")
        verified_email = str(google_user.get("email", "")).lower()
        if verified_email != email:
            raise HTTPException(status_code=401, detail="Email mismatch with verified Google token.")
        if not name:
            name = google_user.get("name") or google_user.get("given_name") or email.split("@")[0].title()

    if not name:
        name = email.split("@")[0].replace(".", " ").title()
        
    try:
        conn = get_db_connection()
        c = conn.cursor()
        c.execute('SELECT id, username, email, display_name, avatar_url, tier, password_hash, salt, auth_provider FROM users WHERE email = ?', (email,))
        row = c.fetchone()
        
        device_secret = str(data.get("device_secret", "")).strip()
        if row:
            user_id, username, email, display_name, avatar_url, tier, pw_hash, salt, auth_provider = row
            if not google_id_token:
                if password:
                    try:
                        start_login_attempt(email)
                    except HTTPException:
                        conn.close()
                        raise
                if auth_provider == 'password':
                    if not password:
                        conn.close()
                        raise HTTPException(status_code=401, detail="This account is password-protected. Please enter your password to sign in.")
                    if not verify_pw(password, pw_hash, salt):
                        conn.close()
                        raise HTTPException(status_code=401, detail="Incorrect password for this account.")
                elif auth_provider == 'google':
                    if not password or not verify_pw(password, pw_hash, salt):
                        conn.close()
                        raise HTTPException(status_code=401, detail="Google verification required for this account. Please use Google Sign-In.")
                else:
                    # google_device account: verify either password or matching bound device_secret
                    if password:
                        if not verify_pw(password, pw_hash, salt):
                            conn.close()
                            raise HTTPException(status_code=401, detail="Incorrect password for this account.")
                    elif not device_secret or not verify_pw(device_secret, pw_hash, salt):
                        conn.close()
                        raise HTTPException(status_code=401, detail="Device verification required. Please sign in with Google or your account password.")
                if password:
                    forget_login_attempt(email)
        else:
            if not google_id_token:
                if data.get("renew_only") and mail_enabled():
                    # The app renewing a sign-in by itself must not send anyone an email
                    conn.close()
                    raise HTTPException(status_code=401, detail="Please sign in again.")
                problem = email_code_problem(email, str(data.get("email_code", "")).strip())
                if problem:
                    conn.close()
                    return problem
            base_username = email.split("@")[0].lower().replace(".", "_")[:20]
            username = base_username
            c.execute('SELECT id FROM users WHERE username = ?', (username,))
            if c.fetchone():
                username = f"{base_username}_{secrets.token_hex(2)}"
                
            # A password typed at sign-up becomes the account password.
            provider = 'google' if google_id_token else ('password' if password else 'google_device')
            secret_seed = password or (device_secret if not google_id_token and device_secret else secrets.token_hex(16))
            hashed, salt = hash_pw(secret_seed)
            c.execute('''
                INSERT INTO users (username, email, password_hash, salt, display_name, auth_provider)
                VALUES (?, ?, ?, ?, ?, ?)
                RETURNING id
            ''', (username, email, hashed, salt, name, provider))
            user_id = c.fetchone()[0]
            display_name = name
            avatar_url = ""
            tier = "VIP Hi-Fi"
            auth_provider = provider
            
        token = create_user_session(c, user_id)
        conn.commit()
        conn.close()
        EMAIL_CODES.pop(email, None)
        
        return {
            "success": True,
            "message": f"Signed in as {display_name} ({email})",
            "token": token,
            "user": {
                "id": user_id,
                "username": username,
                "email": email,
                "display_name": display_name,
                "avatar_url": avatar_url or "",
                "tier": tier or "VIP Hi-Fi",
                "has_password": auth_provider == "password"
            }
        }
    except HTTPException:
        raise
    except Exception as e:
        if type(e).__name__ in ("IntegrityError", "UniqueViolation"):  # someone else was a moment faster
            raise HTTPException(status_code=409, detail="Username or email already in use")
        logger.exception("Gmail sign-in failed")
        raise HTTPException(status_code=500, detail="Sign-in failed. Please try again.")

@app.get("/api/auth/me")
def auth_me(request: Request):
    user = get_current_user_from_request(request)
    if not user:
        return {"authenticated": False, "user": None}
    return {"authenticated": True, "user": user}

@app.post("/api/auth/logout")
def auth_logout(request: Request):
    auth_header = request.headers.get("Authorization")
    token = None
    if auth_header and auth_header.startswith("Bearer "):
        token = auth_header.split(" ")[1].strip()
    if token:
        try:
            conn = get_db_connection()
            c = conn.cursor()
            c.execute("DELETE FROM sessions WHERE token = ?", (token,))
            conn.commit()
            conn.close()
        except Exception:
            pass
    return {"success": True, "message": "Signed out successfully"}

@app.post("/api/auth/revoke")
def auth_revoke(request: Request, body: JsonBody = Depends(read_json_body)):
    """Revokes queued offline logout session tokens."""
    try:
        data = body.json()
        tokens = data.get("tokens") or []
    except Exception:
        tokens = []
    if tokens and isinstance(tokens, list):
        clean_tokens = [str(t).strip() for t in tokens if str(t).strip()]
        if clean_tokens:
            try:
                conn = get_db_connection()
                c = conn.cursor()
                placeholders = ",".join("?" for _ in clean_tokens)
                c.execute(f"DELETE FROM sessions WHERE token IN ({placeholders})", clean_tokens)
                conn.commit()
                conn.close()
            except Exception:
                pass
    return {"success": True, "revoked": len(tokens)}

@app.post("/api/auth/logout-all")
def auth_logout_all(request: Request):
    """Revokes all active sessions across every device for the authenticated user."""
    user = get_current_user_from_request(request)
    if not user:
        raise HTTPException(status_code=401, detail="Authentication required")
    try:
        conn = get_db_connection()
        c = conn.cursor()
        c.execute("DELETE FROM sessions WHERE user_id = ?", (user["id"],))
        conn.commit()
        conn.close()
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"Failed to revoke sessions: {str(e)}")
    return {"success": True, "message": "Signed out from all devices"}

@app.get("/api/auth/preferences")
def auth_get_preferences(request: Request):
    user = get_current_user_from_request(request)
    if not user:
        raise HTTPException(status_code=401, detail="Authentication required")
    return {"success": True, "preferences": load_user_preferences(user["id"])}

@app.put("/api/auth/preferences")
def auth_update_preferences(request: Request, body: JsonBody = Depends(read_json_body)):
    user = get_current_user_from_request(request)
    if not user:
        raise HTTPException(status_code=401, detail="Authentication required")
    try:
        data = body.json()
    except Exception:
        raise HTTPException(status_code=400, detail="Invalid JSON payload")

    allowed_keys = ("languages", "moods", "artists")
    profile = {key: data.get(key, []) for key in allowed_keys}
    for key in allowed_keys:
        if not isinstance(profile[key], list):
            raise HTTPException(status_code=400, detail=f"{key} must be a JSON array")

    saved = save_user_preferences(user["id"], profile)
    return {"success": True, "message": "Taste preferences saved", "preferences": saved}

@app.post("/api/auth/profile")
def auth_update_profile(request: Request, body: JsonBody = Depends(read_json_body)):
    """Updates display_name and optional avatar_url for the authenticated user."""
    user = get_current_user_from_request(request)
    if not user:
        raise HTTPException(status_code=401, detail="Authentication required")
    try:
        data = body.json()
    except Exception:
        raise HTTPException(status_code=400, detail="Invalid JSON payload")

    display_name = str(data.get("display_name", "")).strip()
    avatar_url = data.get("avatar_url")
    if len(display_name) < 2:
        raise HTTPException(status_code=400, detail="Display name must be at least 2 characters")
    if len(display_name) > 50:
        display_name = display_name[:50]

    try:
        conn = get_db_connection()
        c = conn.cursor()
        if avatar_url is not None:
            c.execute("UPDATE users SET display_name = ?, avatar_url = ? WHERE id = ?", (display_name, str(avatar_url).strip(), user["id"]))
        else:
            c.execute("UPDATE users SET display_name = ? WHERE id = ?", (display_name, user["id"]))
        conn.commit()
        c.execute("SELECT id, username, email, display_name, avatar_url, tier, auth_provider FROM users WHERE id = ?", (user["id"],))
        row = c.fetchone()
        conn.close()
        return {
            "success": True,
            "message": "Profile updated",
            "user": {
                "id": row[0],
                "username": row[1],
                "email": row[2],
                "display_name": row[3] or row[1],
                "avatar_url": row[4] or "",
                "tier": row[5] or "VIP Hi-Fi",
                "has_password": row[6] == "password"
            }
        }
    except Exception:
        logger.exception("Profile update failed")
        raise HTTPException(status_code=500, detail="Profile update failed. Please try again.")

@app.post("/api/auth/password")
def auth_change_password(request: Request, body: JsonBody = Depends(read_json_body)):
    """Changes or sets account password using PBKDF2 hashing."""
    user = get_current_user_from_request(request)
    if not user:
        raise HTTPException(status_code=401, detail="Authentication required")
    try:
        data = body.json()
    except Exception:
        raise HTTPException(status_code=400, detail="Invalid JSON payload")

    current_password = str(data.get("current_password", "")).strip()
    new_password = str(data.get("new_password", "")).strip()
    if len(new_password) < MIN_PASSWORD_LENGTH:
        raise HTTPException(status_code=400, detail=f"New password must be at least {MIN_PASSWORD_LENGTH} characters")

    try:
        conn = get_db_connection()
        c = conn.cursor()
        c.execute("SELECT password_hash, salt, auth_provider FROM users WHERE id = ?", (user["id"],))
        row = c.fetchone()
        if not row:
            conn.close()
            raise HTTPException(status_code=404, detail="Account not found")
        pw_hash, salt, auth_provider = row

        if auth_provider == "password":
            if not current_password or not verify_pw(current_password, pw_hash, salt):
                conn.close()
                raise HTTPException(status_code=401, detail="Current password is incorrect")

        new_hash, new_salt = hash_pw(new_password)
        c.execute("UPDATE users SET password_hash = ?, salt = ?, auth_provider = 'password' WHERE id = ?", (new_hash, new_salt, user["id"]))
        # Every other device has to sign in again with the new password
        this_device = request.headers.get("Authorization", "").split(" ")[-1].strip()
        c.execute("DELETE FROM sessions WHERE user_id = ? AND token <> ?", (user["id"], this_device))
        conn.commit()
        conn.close()
        return {"success": True, "message": "Password updated successfully"}
    except HTTPException:
        raise
    except Exception:
        logger.exception("Password update failed")
        raise HTTPException(status_code=500, detail="Password update failed. Please try again.")

@app.post("/api/auth/delete")
def auth_delete_account(request: Request):
    """Permanently deletes the user's account, sessions, and synced cloud library."""
    user = get_current_user_from_request(request)
    if not user:
        raise HTTPException(status_code=401, detail="Authentication required")
    try:
        conn = get_db_connection()
        c = conn.cursor()
        c.execute("DELETE FROM sessions WHERE user_id = ?", (user["id"],))
        c.execute("DELETE FROM user_library WHERE user_id = ?", (user["id"],))
        c.execute("DELETE FROM user_preferences WHERE user_id = ?", (str(user["id"]),))
        c.execute("DELETE FROM shared_playlists WHERE owner_id = ?", (user["id"],))
        c.execute("DELETE FROM users WHERE id = ?", (user["id"],))
        conn.commit()
        conn.close()
        return {"success": True, "message": "Account permanently deleted"}
    except Exception:
        logger.exception("Account deletion failed")
        raise HTTPException(status_code=500, detail="Account deletion failed. Please try again.")

# ---------------------------------------------------------------------------
# Password reset with a code made by the server owner
#
# Without email (see mail_enabled), the owner makes a code (scripts/password_reset_code.py,
# or POST /api/admin/password-reset-code with the admin token) and passes it on.
# The code is an HMAC keyed with the account's current password hash, so it needs no
# storage, can't be guessed without database access, stops working once used (the
# hash changes) and expires after RESET_CODE_HOURS.
# ---------------------------------------------------------------------------
RESET_CODE_HOURS = 2
_RESET_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"


def _reset_code_for(user_id, pw_hash: str, salt: str, window: int) -> str:
    digest = hmac.new(f"{salt}:{pw_hash}".encode(), f"reset:{user_id}:{window}".encode(), hashlib.sha256).digest()
    chars = "".join(_RESET_ALPHABET[b % len(_RESET_ALPHABET)] for b in digest[:10])
    return f"{chars[:5]}-{chars[5:]}"


def _find_user_for_reset(cursor, identifier: str):
    identifier = (identifier or "").strip().lower()
    if not identifier:
        return None
    cursor.execute("SELECT id, email, password_hash, salt FROM users WHERE username = ? OR email = ? "
                   "ORDER BY CASE WHEN email = ? THEN 0 ELSE 1 END", (identifier, identifier, identifier))
    return cursor.fetchone()


def make_password_reset_code(identifier: str) -> Optional[dict]:
    """Returns {"email", "code", "valid_hours"} for the account, or None if there's no such account."""
    conn = get_db_connection()
    try:
        row = _find_user_for_reset(conn.cursor(), identifier)
    finally:
        conn.close()
    if not row:
        return None
    window = int(time.time() // 3600)
    return {"email": row[1], "code": _reset_code_for(row[0], row[2], row[3], window), "valid_hours": RESET_CODE_HOURS - 1}


@app.post("/api/admin/password-reset-code")
def admin_password_reset_code(request: Request, body: JsonBody = Depends(read_json_body)):
    require_admin(request)
    try:
        data = body.json()
    except Exception:
        raise HTTPException(status_code=400, detail="Invalid JSON payload")
    result = make_password_reset_code(str(data.get("identifier", "")))
    if not result:
        raise HTTPException(status_code=404, detail="No account with that username or email")
    return {"success": True, **result}


@app.post("/api/auth/reset-code")
def auth_email_reset_code(request: Request, background: BackgroundTasks, body: JsonBody = Depends(read_json_body)):
    """Emails a password reset code. The answer never says whether the account exists."""
    check_auth_rate_limit(request, max_requests=5, bucket="reset-code")
    try:
        data = body.json()
    except Exception:
        raise HTTPException(status_code=400, detail="Invalid JSON payload")
    identifier = str(data.get("identifier", "")).strip()
    if not identifier:
        raise HTTPException(status_code=400, detail="Enter your email or username first.")
    if not mail_enabled():
        raise HTTPException(status_code=503, detail="This server can't send emails yet. Ask whoever runs it for a reset code.")
    result = make_password_reset_code(identifier)
    if result and _may_email(result["email"]):
        background.add_task(
            send_email, result["email"], "Your Musiqora password reset code",
            f"Your reset code is {result['code']}\n\nIt works once, for about an hour. If you didn't ask for it, ignore this email.")
    return {"success": True, "message": "If that account exists, a code is on its way to its email address."}


@app.post("/api/auth/reset-password")
def auth_reset_password(request: Request, body: JsonBody = Depends(read_json_body)):
    check_auth_rate_limit(request, max_requests=5, bucket="reset")
    try:
        data = body.json()
    except Exception:
        raise HTTPException(status_code=400, detail="Invalid JSON payload")
    identifier = str(data.get("identifier", ""))
    code = str(data.get("code", "")).strip().upper().replace(" ", "")
    if len(code) == 10 and "-" not in code:
        code = f"{code[:5]}-{code[5:]}"
    new_password = str(data.get("new_password", "")).strip()
    if len(new_password) < MIN_PASSWORD_LENGTH:
        raise HTTPException(status_code=400, detail=f"New password must be at least {MIN_PASSWORD_LENGTH} characters")

    invalid = HTTPException(status_code=400, detail="That reset code is wrong or has expired.")
    conn = get_db_connection()
    try:
        c = conn.cursor()
        row = _find_user_for_reset(c, identifier)
        if not row:
            raise invalid
        user_id, email, pw_hash, salt = row
        now_window = int(time.time() // 3600)
        if not any(hmac.compare_digest(code, _reset_code_for(user_id, pw_hash, salt, w))
                   for w in range(now_window - RESET_CODE_HOURS + 1, now_window + 1)):
            raise invalid
        new_hash, new_salt = hash_pw(new_password)
        c.execute("UPDATE users SET password_hash = ?, salt = ?, auth_provider = 'password' WHERE id = ?", (new_hash, new_salt, user_id))
        # Whoever had the old password is signed out everywhere.
        c.execute("DELETE FROM sessions WHERE user_id = ?", (user_id,))
        conn.commit()
    finally:
        conn.close()
    with AUTH_RATE_LOCK:
        LOGIN_FAILURES.pop(str(email or "").lower(), None)  # earlier wrong guesses no longer count
    return {"success": True, "message": "Password reset. Sign in with your new password.", "email": email}

@app.post("/api/auth/sync")
def auth_sync(request: Request, body: JsonBody = Depends(read_json_body)):
    user = get_current_user_from_request(request)
    if not user:
        raise HTTPException(status_code=401, detail="Sign in required to sync library")
    # Read, merge, write: two devices at once must take turns or one loses its changes
    with key_lock(f"library:{user['id']}"):
        return _auth_sync(user, body)


def _auth_sync(user: dict, body: JsonBody):
    try:
        data = body.json()
        incoming_liked = data.get("liked_songs", [])
        incoming_playlists = data.get("custom_playlists", [])
        incoming_searches = data.get("recent_searches", [])
        incoming_deleted = set()
        for x in data.get("deleted_playlist_ids", []):
            pid = str(x.get("id") if isinstance(x, dict) else x or "").strip()
            if pid:
                incoming_deleted.add(pid)

        conn = get_db_connection()
        c = conn.cursor()
        c.execute("SELECT liked_songs, custom_playlists, recent_searches, deleted_playlist_ids FROM user_library WHERE user_id = ?", (user["id"],))
        row = c.fetchone()
        
        existing_liked = []
        existing_playlists = []
        existing_searches = []
        existing_deleted = []
        if row:
            try: existing_liked = json.loads(row[0] or "[]")
            except Exception: pass
            try: existing_playlists = json.loads(row[1] or "[]")
            except Exception: pass
            try: existing_searches = json.loads(row[2] or "[]")
            except Exception: pass
            try: existing_deleted = json.loads(row[3] or "[]")
            except Exception: pass
            
        all_deleted_ids = set(str(x) for x in existing_deleted if x).union(incoming_deleted)

        # 1. Safely extract song IDs and handle both dicts and primitive strings/ints
        def extract_song_id(item):
            if isinstance(item, dict):
                return str(item.get("id") or item.get("track_id") or "").strip()
            return str(item or "").strip()

        clean_unliked = set()
        for x in data.get("unliked_songs", []):
            x_id = extract_song_id(x)
            if x_id:
                clean_unliked.add(x_id)

        # A song unliked on one phone must not come back from another phone that still has it.
        # Only a new like (newly_liked) brings it back.
        unliked_before, liked_tracks = load_like_state(c, user["id"])
        newly_liked = {extract_song_id(x) for x in data.get("newly_liked", [])} - clean_unliked
        clean_unliked |= {x for x in unliked_before if x not in newly_liked}
        for track in data.get("liked_tracks", []):
            details = liked_track_details(track)
            if details:
                liked_tracks[details["id"]] = details

        seen_liked = set()
        merged_liked = []
        for s in (existing_liked + incoming_liked):
            s_id = extract_song_id(s)
            if s_id and s_id not in clean_unliked and s_id not in seen_liked:
                seen_liked.add(s_id)
                merged_liked.append(s_id)
        
        # 2. Deep merge of Custom Playlists with full order, cover, and track sequence fidelity
        merged_playlists = merge_custom_playlists(
            existing_playlists, incoming_playlists, all_deleted_ids, data.get("playlist_bases"))
        
        # 3. Non-destructive merge of Recent Searches
        seen_queries = set()
        merged_searches = []
        for s in (incoming_searches + existing_searches):
            # Opened artist and album pages are saved with a title instead of a query
            q = str(((s.get("query") or s.get("title")) if isinstance(s, dict) else s) or "").strip().lower()
            if q and q not in seen_queries:
                seen_queries.add(q)
                merged_searches.append(s)
        merged_searches = merged_searches[:50]
        
        now_ts = int(time.time() * 1000)
        c.execute('''
            INSERT INTO user_library (user_id, liked_songs, custom_playlists, recent_searches, deleted_playlist_ids, updated_at)
            VALUES (?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
            ON CONFLICT(user_id) DO UPDATE SET
                liked_songs=excluded.liked_songs,
                custom_playlists=excluded.custom_playlists,
                recent_searches=excluded.recent_searches,
                deleted_playlist_ids=excluded.deleted_playlist_ids,
                updated_at=CURRENT_TIMESTAMP
        ''', (user["id"], json.dumps(merged_liked), json.dumps(merged_playlists), json.dumps(merged_searches), json.dumps(list(all_deleted_ids))))
        like_state = save_like_state(c, user["id"], unliked_before + sorted(clean_unliked), liked_tracks, merged_liked)
        conn.commit()
        conn.close()
        
        return {
            "success": True, 
            "version": now_ts,
            "message": "Library seamlessly synchronized",
            "merged_library": {
                "liked_songs": merged_liked,
                "custom_playlists": merged_playlists,
                "recent_searches": merged_searches,
                "deleted_playlist_ids": list(all_deleted_ids),
                **like_state
            }
        }
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"Sync error: {str(e)}")

@app.post("/api/auth/sync/mutation")
def auth_sync_mutation(request: Request, body: JsonBody = Depends(read_json_body)):
    user = get_current_user_from_request(request)
    if not user:
        raise HTTPException(status_code=401, detail="Sign in required")
    # Read, merge, write: two devices at once must take turns or one loses its changes
    with key_lock(f"library:{user['id']}"):
        return _auth_sync_mutation(user, body)


def _auth_sync_mutation(user: dict, body: JsonBody):
    try:
        data = body.json()
        action = data.get("action")
        
        conn = get_db_connection()
        c = conn.cursor()
        c.execute("SELECT liked_songs, custom_playlists, recent_searches, deleted_playlist_ids FROM user_library WHERE user_id = ?", (user["id"],))
        row = c.fetchone()
        
        liked_songs = []
        custom_playlists = []
        recent_searches = []
        deleted_playlist_ids = set()
        if row:
            try: liked_songs = json.loads(row[0] or "[]")
            except Exception: pass
            try: custom_playlists = json.loads(row[1] or "[]")
            except Exception: pass
            try: recent_searches = json.loads(row[2] or "[]")
            except Exception: pass
            try: deleted_playlist_ids = set(str(x) for x in json.loads(row[3] or "[]") if x)
            except Exception: pass

        unliked_songs, liked_tracks = load_like_state(c, user["id"])

        pl_dict = OrderedDict()
        for p in custom_playlists:
            norm = normalize_playlist(p)
            if norm and norm["id"] not in deleted_playlist_ids:
                pl_dict[norm["id"]] = norm
                
        now_ts = int(time.time() * 1000)
        
        if action == "ADD_TRACK":
            pl_id = str(data.get("playlist_id", ""))
            track = data.get("track")
            if pl_id in pl_dict and track and isinstance(track, dict):
                pl = pl_dict[pl_id]
                existing_ids = set(str(s.get("id")) for s in pl.get("songs", []))
                if str(track.get("id")) not in existing_ids:
                    pl["songs"].append(track)
                    pl["track_count"] = len(pl["songs"])
                    if not pl.get("cover_url") and track.get("cover_url"):
                        pl["cover_url"] = track["cover_url"]
                    pl["updatedAt"] = now_ts

        elif action == "REMOVE_TRACK":
            pl_id = str(data.get("playlist_id", ""))
            track_id = str(data.get("track_id", ""))
            if pl_id in pl_dict:
                pl = pl_dict[pl_id]
                pl["songs"] = [s for s in pl.get("songs", []) if str(s.get("id")) != track_id]
                pl["track_count"] = len(pl["songs"])
                pl["updatedAt"] = now_ts

        elif action == "REORDER_TRACKS":
            pl_id = str(data.get("playlist_id", ""))
            songs = data.get("songs", [])
            if pl_id in pl_dict and isinstance(songs, list):
                pl = pl_dict[pl_id]
                pl["songs"] = songs
                pl["track_count"] = len(songs)
                pl["updatedAt"] = int(data.get("updatedAt") or now_ts)

        elif action == "UPDATE_PLAYLIST":
            pl_id = str(data.get("playlist_id", ""))
            if pl_id in pl_dict:
                pl = pl_dict[pl_id]
                if data.get("name"):
                    pl["name"] = data["name"]
                    pl["title"] = data["name"]
                if "description" in data:
                    pl["description"] = data["description"]
                if "cover_url" in data and data["cover_url"]:
                    pl["cover_url"] = data["cover_url"]
                pl["updatedAt"] = int(data.get("updatedAt") or now_ts)

        elif action == "CREATE_PLAYLIST":
            new_pl = normalize_playlist(data.get("playlist"))
            if new_pl:
                updated_items = OrderedDict()
                updated_items[new_pl["id"]] = new_pl
                for k, v in pl_dict.items():
                    if k != new_pl["id"]:
                        updated_items[k] = v
                pl_dict = updated_items
                deleted_playlist_ids.discard(new_pl["id"])

        elif action == "DELETE_PLAYLIST":
            pl_id = str(data.get("playlist_id", "")).strip()
            if pl_id:
                if pl_id in pl_dict:
                    del pl_dict[pl_id]
                deleted_playlist_ids.add(pl_id)

        elif action == "LIKE_SONG":
            track = data.get("track")
            tid = str(track.get("id") if isinstance(track, dict) else (data.get("track_id") or "")).strip()
            if tid and tid not in [str(x) for x in liked_songs]:
                liked_songs.append(tid)
            unliked_songs = [x for x in unliked_songs if x != tid]
            details = liked_track_details(track)
            if tid and details:
                liked_tracks[tid] = details

        elif action == "UNLIKE_SONG":
            tid = str(data.get("track_id", "")).strip()
            liked_songs = [s for s in liked_songs if str(s) != tid]
            if tid:
                unliked_songs = [x for x in unliked_songs if x != tid] + [tid]

        updated_playlists = list(pl_dict.values())
        
        c.execute('''
            INSERT INTO user_library (user_id, liked_songs, custom_playlists, recent_searches, deleted_playlist_ids, updated_at)
            VALUES (?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
            ON CONFLICT(user_id) DO UPDATE SET
                liked_songs=excluded.liked_songs,
                custom_playlists=excluded.custom_playlists,
                recent_searches=excluded.recent_searches,
                deleted_playlist_ids=excluded.deleted_playlist_ids,
                updated_at=CURRENT_TIMESTAMP
        ''', (user["id"], json.dumps(liked_songs), json.dumps(updated_playlists), json.dumps(recent_searches), json.dumps(list(deleted_playlist_ids))))
        like_state = save_like_state(c, user["id"], unliked_songs, liked_tracks, liked_songs)
        conn.commit()
        conn.close()
        
        return {
            "success": True,
            "version": now_ts,
            "merged_library": {
                "liked_songs": liked_songs,
                "custom_playlists": updated_playlists,
                "recent_searches": recent_searches,
                "deleted_playlist_ids": list(deleted_playlist_ids),
                **like_state
            }
        }
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"Mutation error: {str(e)}")

@app.get("/api/auth/library")
def auth_get_library(request: Request):
    user = get_current_user_from_request(request)
    if not user:
        raise HTTPException(status_code=401, detail="Sign in required")
    try:
        conn = get_db_connection()
        c = conn.cursor()
        c.execute("SELECT liked_songs, custom_playlists, recent_searches, updated_at, deleted_playlist_ids FROM user_library WHERE user_id = ?", (user["id"],))
        row = c.fetchone()
        unliked_songs, liked_tracks = load_like_state(c, user["id"])
        conn.close()
        if row:
            raw_pls = json.loads(row[1] or "[]")
            deleted_ids = []
            if len(row) > 4 and row[4]:
                try:
                    deleted_ids = json.loads(row[4] or "[]")
                except Exception:
                    pass
            deleted_set = set(str(x) for x in deleted_ids if x)
            norm_pls = []
            for p in raw_pls:
                n = normalize_playlist(p)
                if n and n["id"] not in deleted_set:
                    norm_pls.append(n)
            return {
                "success": True,
                "version": int(time.time() * 1000),
                "liked_songs": json.loads(row[0] or "[]"),
                "custom_playlists": norm_pls,
                "recent_searches": json.loads(row[2] or "[]") if len(row) > 2 and row[2] else [],
                "deleted_playlist_ids": list(deleted_set),
                "unliked_songs": unliked_songs,
                "liked_tracks": liked_tracks
            }
        return {"success": True, "version": int(time.time() * 1000), "liked_songs": [], "custom_playlists": [], "recent_searches": [], "deleted_playlist_ids": [], "unliked_songs": [], "liked_tracks": {}}
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"Fetch error: {str(e)}")

@app.get("/login")
@app.head("/login")
@app.get("/login.html")  # an old stand-alone page used this address
@app.head("/login.html")
def login_route():
    return RedirectResponse(url="/?login=true")


@app.get("/r/{code}")
@app.head("/r/{code}")
def room_invite_link(code: str):
    """Invite links. Phones with the Android app open them there; everyone else gets the website."""
    return RedirectResponse(url=f"/?room={urllib.parse.quote(code[:20], safe='')}")


@app.get("/.well-known/assetlinks.json")
def android_asset_links():
    """Lets Android open this site's /r/ links in the app signed with this certificate."""
    return [{
        "relation": ["delegate_permission/common.handle_all_urls"],
        "target": {
            "namespace": "android_app",
            "package_name": "com.musiqora.music",
            "sha256_cert_fingerprints": [
                "A1:81:D2:11:3B:73:A2:63:89:29:3C:7D:CD:89:BA:F1:91:7F:04:02:E8:8E:E6:C7:43:24:7F:ED:C8:9E:80:56"
            ],
        },
    }]


# =========================================================================
# OPTION D: ZERO-CONFIG MDNS / ZEROCONF BROADCAST (musiqora.local)
# =========================================================================

def get_local_ip() -> str:
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        s.connect(('8.8.8.8', 80))
        ip = s.getsockname()[0]
    except Exception:
        ip = '127.0.0.1'
    finally:
        s.close()
    return ip

ZEROCONF_INSTANCE: Optional[Zeroconf] = None
ZEROCONF_SERVICE_INFO: Optional[ServiceInfo] = None

def start_zeroconf_broadcast():
    global ZEROCONF_INSTANCE, ZEROCONF_SERVICE_INFO
    try:
        local_ip = get_local_ip()
        ip_bytes = socket.inet_aton(local_ip)
        port = int(os.environ.get("PORT", 8080))
        
        info = ServiceInfo(
            "_http._tcp.local.",
            "Musiqora Music Server._http._tcp.local.",
            addresses=[ip_bytes],
            port=port,
            properties={"path": "/", "app": "musiqora", "version": "2.0"},
            server="musiqora.local.",
        )
        zc = Zeroconf(ip_version=IPVersion.V4Only)
        zc.register_service(info, allow_name_change=True)
        ZEROCONF_INSTANCE = zc
        ZEROCONF_SERVICE_INFO = info
        print(f"[Zeroconf] Broadcast active: http://musiqora.local:{port}/ (IP: {local_ip})")
    except Exception as e:
        print(f"[Zeroconf] Broadcast notice: {e}")

threading.Thread(target=start_zeroconf_broadcast, daemon=True).start()

# ---- Crash reports from the web app and the Android app ----
CLIENT_ERROR_LIMITS: Dict[str, List[float]] = {}
CLIENT_ERROR_LOCK = threading.Lock()
CLIENT_ERROR_MAX_PER_MINUTE = 20

@app.post("/api/client-errors")
async def report_client_error(request: Request):
    """Receives crash reports from the apps. Logged (and sent to Sentry when enabled).
    Size-capped and rate-limited per device; never stores personal data on purpose."""
    ip = _client_ip(request)
    now = time.time()
    with CLIENT_ERROR_LOCK:
        recent = [t for t in CLIENT_ERROR_LIMITS.get(ip, []) if now - t < 60]
        if len(recent) >= CLIENT_ERROR_MAX_PER_MINUTE:
            CLIENT_ERROR_LIMITS[ip] = recent
            return JSONResponse({"success": False, "error": "rate_limited"}, status_code=429)
        recent.append(now)
        CLIENT_ERROR_LIMITS[ip] = recent
        if len(CLIENT_ERROR_LIMITS) > 5000:  # don't grow forever
            CLIENT_ERROR_LIMITS.clear()
    try:
        body = await request.json()
    except Exception:
        body = {}
    if not isinstance(body, dict):
        body = {}
    report = {
        key: clip_text(str(body.get(key) or ""), limit)
        for key, limit in (("platform", 20), ("kind", 40), ("message", 500), ("source", 300),
                           ("stack", 4000), ("app_version", 40), ("page", 200))
    }
    report["line"] = _safe_int(body.get("line"))
    logger.error("[client-error] %s %s: %s @ %s:%s\n%s", report["platform"] or "web", report["kind"],
                 report["message"], report["source"], report["line"], report["stack"])
    if SENTRY_ENABLED:
        try:
            with sentry_sdk.new_scope() as scope:
                for key, value in report.items():
                    scope.set_extra(key, value)
                scope.set_tag("platform", report["platform"] or "web")
                sentry_sdk.capture_message(f"[{report['platform'] or 'web'}] {report['message'][:200]}", level="error")
        except Exception:
            pass
    return {"success": True}

@app.api_route("/api/ping", methods=["GET", "HEAD"])
def ping_server():
    pub_url = ""
    try:
        if os.path.exists(".public_tunnel_url"):
            with open(".public_tunnel_url", "r") as tf:
                pub_url = tf.read().strip()
    except Exception:
        pass
    return {"status": "ok", "app": "musiqora", "version": "2.0.0", "public_url": pub_url,
            # False on a host with a temporary disk means accounts are lost on restart.
            "database": db.is_postgres(), "email": mail_enabled()}

@app.get("/api/network/info")
def get_network_info():
    local_ip = get_local_ip()
    port = int(os.environ.get("PORT", 8080))
    hostname = socket.gethostname().replace(".local", "")
    return {
        "local_ip": local_ip,
        "port": port,
        "mDNS_url": f"http://musiqora.local:{port}/",
        "hostname_url": f"http://{hostname}.local:{port}/",
        "ip_url": f"http://{local_ip}:{port}/",
        "is_local_broadcast": ZEROCONF_INSTANCE is not None
    }


# =========================================================================
# OPTION A: MUSIQORA FAMILY JAM (LOCAL WI-FI GROUP SESSION ENGINE)
# =========================================================================

# =========================================================================
# FEATURE: ROOM INVITE – REAL-TIME SOCIAL MUSIC LISTENING ENGINE
# =========================================================================

class MusicRoom:
    def __init__(self, room_id: str, name: str, host_id: str, host_name: str, host_avatar: str = "🎧", privacy: str = "public", mood: str = "chill", room_type: str = "collaborative", passcode: str = "", cover_url: str = ""):
        self.id = room_id if room_id.startswith("RM-") else f"RM-{room_id}"
        self.code = self.id.replace("RM-", "")
        self.name = name or f"{host_name}'s Music Room"
        self.host_id = host_id
        self.host_name = host_name
        self.host_avatar = host_avatar or "🎧"
        self.privacy = privacy # "public" or "private"
        self.mood = mood # "chill", "party", "romantic", "focus", "sad", "custom"
        self.room_type = room_type # "collaborative" (Discovery), "dj" (Host Only), "private", "public"
        self.passcode = passcode.strip() if passcode else ""
        self.cover_url = cover_url or ""
        self.created_at = time.time()
        self.updated_at = time.time()

        # Playback & DJ Control
        self.current_dj_id = host_id
        self.current_dj_name = host_name
        self.current_dj_avatar = host_avatar
        self.dj_remaining_tracks = 0
        self.current_track: Optional[Dict] = None
        self.is_playing: bool = False
        self.position_ms: int = 0
        self.server_timestamp: float = time.time()

        # Shared Queue & Session History
        self.queue: List[Dict] = []
        self.history: List[Dict] = [] # Room Memories session history

        # Membership & Connections
        self.participants: Dict[str, Dict] = {
            host_id: {
                "id": host_id,
                "name": host_name,
                "avatar": host_avatar,
                "role": "host",
                "is_dj": True,
                "joined_at": time.time()
            }
        }
        self.connections: Dict[str, WebSocket] = {}
        self.away_members: Dict[str, Dict] = {}  # dropped after a long disconnect; restored if they return
        self.away_host_id: Optional[str] = None  # a host who lost connection gets the room back

        # Social, Reactions, Skip Voting & Song Battles
        self.votes_to_skip: set = set()
        self.chat_messages: List[Dict] = []
        self.active_battle: Optional[Dict] = None # {id, track_a, track_b, votes_a: set, votes_b: set, expires_at}
        self.peacekeeper_mode: bool = False
        self.veto_tokens: Dict[str, int] = {host_id: 2}

        # Per-member secrets. A member ID alone is public (it's in to_dict), so every
        # action must also present the secret token issued on create/join.
        # Only SHA-256 hashes are kept in memory and on disk.
        self.member_secret_hashes: Dict[str, str] = {}

    @staticmethod
    def _hash_member_token(token: str) -> str:
        return hashlib.sha256(token.encode("utf-8")).hexdigest()

    def issue_member_token(self, user_id: str) -> str:
        token = secrets.token_urlsafe(24)
        self.member_secret_hashes[user_id] = self._hash_member_token(token)
        return token

    def has_member_secret(self, user_id: str) -> bool:
        return bool(user_id) and user_id in self.member_secret_hashes

    def verify_member(self, user_id: Optional[str], token: Optional[str]) -> bool:
        if not user_id or not token:
            return False
        expected = self.member_secret_hashes.get(str(user_id))
        if not expected:
            return False
        return hmac.compare_digest(expected, self._hash_member_token(str(token)))

    def to_summary(self):
        """Minimal info safe to show to non-members (discovery list, private rooms)."""
        return {
            "id": self.id,
            "code": self.code,
            "name": self.name,
            "host_id": self.host_id,
            "host_name": self.host_name,
            "host_avatar": self.host_avatar,
            "privacy": self.privacy,
            "mood": self.mood,
            "room_type": self.room_type,
            "cover_url": self.cover_url,
            "has_passcode": bool(self.passcode),
            "member_count": len(self.participants),
            # Without a passcode the link alone lets people in, so it may show the song too
            "current_track": self.current_track if self.privacy != "private" or not self.passcode else None,
            "created_at": self.created_at,
        }

    def live_position_ms(self) -> int:
        """Where the song is right now, not where it was at the last play, pause or seek."""
        if not self.is_playing or not self.current_track:
            return self.position_ms
        return int(self.position_ms + max(0.0, time.time() - self.server_timestamp) * 1000)

    def to_dict(self):
        return {
            "id": self.id,
            "code": self.code,
            "name": self.name,
            "host_id": self.host_id,
            "host_name": self.host_name,
            "host_avatar": self.host_avatar,
            "privacy": self.privacy,
            "mood": self.mood,
            "room_type": self.room_type,
            "cover_url": self.cover_url,
            "has_passcode": bool(self.passcode),
            "current_dj_id": self.current_dj_id,
            "current_dj_name": self.current_dj_name,
            "current_dj_avatar": self.current_dj_avatar,
            "dj_remaining_tracks": self.dj_remaining_tracks,
            "current_track": self.current_track,
            "is_playing": self.is_playing,
            "position_ms": self.live_position_ms(),
            "server_timestamp": time.time(),
            "queue": self.queue,
            "history_count": len(self.history),
            "participants": list(self.participants.values()),
            "member_count": len(self.participants),
            "vote_skip_count": len(self.votes_to_skip),
            "votes_needed": max(1, (len(self.participants) + 1) // 2),
            "chat_messages": self.chat_messages[-50:],
            "active_battle": self.active_battle,
            "peacekeeper_mode": self.peacekeeper_mode,
            "created_at": self.created_at
        }

    def set_dj(self, member_id: str):
        member = self.participants.get(member_id) or {}
        self.current_dj_id = member_id
        self.current_dj_name = member.get("name") or self.host_name
        self.current_dj_avatar = member.get("avatar") or self.host_avatar
        self.dj_remaining_tracks = 0
        for p_id, p in self.participants.items():
            p["is_dj"] = p_id == member_id

    def set_host(self, member_id: str):
        old_host = self.host_id
        member = self.participants[member_id]
        self.host_id = member_id
        self.host_name = member.get("name") or "Host"
        self.host_avatar = member.get("avatar") or "🎧"
        for p_id, p in self.participants.items():
            p["role"] = "host" if p_id == member_id else "member"
        if self.current_dj_id == old_host or self.current_dj_id not in self.participants:
            self.set_dj(member_id)

    def remove_member(self, user_id: str) -> Optional[Dict]:
        """Takes someone out; a leaving host or DJ hands over so the music keeps going."""
        left = self.participants.pop(user_id, None)
        self.votes_to_skip.discard(user_id)
        if user_id == self.host_id and self.participants:
            self.set_host(next((p for p in self.participants if p in self.connections), next(iter(self.participants))))
        elif user_id == self.current_dj_id and self.host_id in self.participants:
            self.set_dj(self.host_id)
        return left

    def apply_playback(self, data: Dict):
        """Song, position and queue sent by whoever controls the room."""
        new_track = data.get("current_track")
        if new_track:
            old_track = self.current_track
            if old_track and old_track.get("id") != new_track.get("id"):
                self.history.append(old_track)
                self.votes_to_skip.clear()
                if self.dj_remaining_tracks > 0:
                    self.dj_remaining_tracks -= 1
                    if self.dj_remaining_tracks == 0:
                        self.set_dj(self.host_id)
            self.current_track = new_track
        if "is_playing" in data:
            self.is_playing = bool(data["is_playing"])
        if "position_ms" in data:
            self.position_ms = int(data["position_ms"] or 0)
        if isinstance(data.get("queue"), list):
            self.queue = data["queue"]
        self.updated_at = self.server_timestamp = time.time()

    def can_control(self, user_id: str) -> bool:
        if self.room_type == "collaborative":
            return True
        return user_id in [self.host_id, self.current_dj_id]

    async def broadcast(self, message: Dict, exclude_client_id: Optional[str] = None):
        dead_conns = []
        for client_id, ws in list(self.connections.items()):
            if client_id == exclude_client_id:
                continue
            try:
                await ws.send_json(message)
            except Exception:
                dead_conns.append(client_id)
        for client_id in dead_conns:
            self.connections.pop(client_id, None)

    def reorder_peacekeeper_queue(self):
        if not self.queue:
            return
        user_buckets: Dict[str, List[Dict]] = {}
        user_order: List[str] = []
        for item in self.queue:
            u_id = item.get("added_by", {}).get("name") or "Anon"
            if u_id not in user_buckets:
                user_buckets[u_id] = []
                user_order.append(u_id)
            user_buckets[u_id].append(item)
            
        interleaved = []
        while any(user_buckets.values()):
            for u in user_order:
                if user_buckets[u]:
                    interleaved.append(user_buckets[u].pop(0))
        self.queue = interleaved

ROOMS: Dict[str, MusicRoom] = {}
JAM_ROOMS = ROOMS
JamRoom = MusicRoom

ROOMS_STORE_FILE = os.path.join(DATA_DIR, "musiqora_rooms.json")

def _room_to_record(r: "MusicRoom") -> Dict[str, Any]:
    return {
        "id": r.id,
        "code": r.code,
        "name": r.name,
        "host_id": r.host_id,
        "host_name": r.host_name,
        "host_avatar": r.host_avatar,
        "privacy": r.privacy,
        "mood": r.mood,
        "room_type": r.room_type,
        "passcode": r.passcode,
        "cover_url": r.cover_url,
        "current_dj_id": r.current_dj_id,
        "current_dj_name": r.current_dj_name,
        "current_dj_avatar": r.current_dj_avatar,
        "dj_remaining_tracks": r.dj_remaining_tracks,
        "current_track": r.current_track,
        "is_playing": r.is_playing,
        "position_ms": r.position_ms,
        "server_timestamp": r.server_timestamp,
        "queue": r.queue,
        "history": r.history,
        "participants": r.participants,
        "member_secret_hashes": r.member_secret_hashes,
        "created_at": r.created_at,
        "updated_at": r.updated_at
    }

def _room_from_record(r_id: str, d: Dict[str, Any]) -> "MusicRoom":
    room = MusicRoom(
        room_id=d.get("id", r_id),
        name=d.get("name", "Music Room"),
        host_id=d.get("host_id", "host"),
        host_name=d.get("host_name", "Host"),
        host_avatar=d.get("host_avatar", "🎧"),
        privacy=d.get("privacy", "public"),
        mood=d.get("mood", "chill"),
        room_type=d.get("room_type", "collaborative"),
        passcode=d.get("passcode", ""),
        cover_url=d.get("cover_url", "")
    )
    room.code = d.get("code", room.code)
    room.current_dj_id = d.get("current_dj_id", room.host_id)
    room.current_dj_name = d.get("current_dj_name", room.host_name)
    room.current_dj_avatar = d.get("current_dj_avatar", room.host_avatar)
    room.dj_remaining_tracks = d.get("dj_remaining_tracks", 0)
    room.current_track = d.get("current_track")
    room.is_playing = d.get("is_playing", False)
    room.position_ms = d.get("position_ms", 0)
    room.server_timestamp = d.get("server_timestamp") or time.time()
    room.queue = d.get("queue", [])
    room.history = d.get("history", [])
    room.participants = d.get("participants", {room.host_id: {"id": room.host_id, "name": room.host_name, "avatar": room.host_avatar, "role": "host", "is_dj": True, "joined_at": time.time()}})
    room.member_secret_hashes = d.get("member_secret_hashes") or {}
    room.created_at = d.get("created_at", time.time())
    room.updated_at = d.get("updated_at", time.time())
    return room

# Room changes are saved in the background, at most about once a second. Playback
# sync can fire many times a second, and writing every one to a network database
# would stall the server.
_ROOMS_DIRTY = threading.Event()
_ROOMS_WRITE_LOCK = threading.Lock()
_ROOMS_WRITER_STARTED = False
ROOMS_SAVE_INTERVAL_SEC = 1.0

def flush_rooms_to_store() -> bool:
    """Writes every room to the database now. Returns False if the snapshot or write failed."""
    with _ROOMS_WRITE_LOCK:
        _ROOMS_DIRTY.clear()
        try:
            records = {}
            for r in list(ROOMS.values()):
                if r.id not in records:
                    records[r.id] = json.dumps(_room_to_record(r), ensure_ascii=False)
        except RuntimeError:
            # A room changed while being copied; try again on the next tick.
            _ROOMS_DIRTY.set()
            return False
        try:
            conn = get_db_connection()
            c = conn.cursor()
            for room_id, data in records.items():
                c.execute(
                    """INSERT INTO room_state (room_id, data, updated_at) VALUES (?, ?, CURRENT_TIMESTAMP)
                       ON CONFLICT(room_id) DO UPDATE SET data = excluded.data, updated_at = CURRENT_TIMESTAMP""",
                    (room_id, data),
                )
            conn.commit()
            conn.close()
            return True
        except Exception as e:
            logger.warning(f"Failed to persist rooms: {e}")
            _ROOMS_DIRTY.set()
            return False

def _rooms_writer_loop():
    while True:
        _ROOMS_DIRTY.wait()
        time.sleep(ROOMS_SAVE_INTERVAL_SEC)
        flush_rooms_to_store()

def persist_rooms_to_disk():
    """Marks rooms as changed; a background thread saves them shortly after."""
    global _ROOMS_WRITER_STARTED
    _ROOMS_DIRTY.set()
    if not _ROOMS_WRITER_STARTED:
        _ROOMS_WRITER_STARTED = True
        threading.Thread(target=_rooms_writer_loop, name="rooms-writer", daemon=True).start()

def _import_legacy_rooms_file():
    """One-time move of musiqora_rooms.json into the database (file renamed to .imported)."""
    if not os.path.exists(ROOMS_STORE_FILE):
        return
    try:
        with open(ROOMS_STORE_FILE, "r", encoding="utf-8") as f:
            data = json.load(f)
        conn = get_db_connection()
        c = conn.cursor()
        for r_id, d in (data or {}).items():
            if isinstance(d, dict):
                c.execute(
                    "INSERT INTO room_state (room_id, data) VALUES (?, ?) ON CONFLICT(room_id) DO NOTHING",
                    (d.get("id", r_id), json.dumps(d, ensure_ascii=False)),
                )
        conn.commit()
        conn.close()
        os.replace(ROOMS_STORE_FILE, ROOMS_STORE_FILE + ".imported")
        logger.info(f"Imported {len(data or {})} rooms into the database.")
    except Exception as e:
        logger.warning(f"Room import failed (file left in place): {e}")

def load_rooms_from_disk():
    _import_legacy_rooms_file()
    try:
        conn = get_db_connection()
        c = conn.cursor()
        c.execute("SELECT room_id, data FROM room_state")
        rows = c.fetchall()
        conn.close()
    except Exception as e:
        logger.warning(f"Failed to load rooms: {e}")
        return
    loaded = 0
    for r_id, raw in rows:
        try:
            room = _room_from_record(r_id, json.loads(raw))
        except Exception as e:
            logger.warning(f"Skipping unreadable room {r_id}: {e}")
            continue
        ROOMS[room.id] = room
        ROOMS[room.code] = room
        loaded += 1
    if loaded:
        logger.info(f"Loaded {loaded} rooms from the database.")

load_rooms_from_disk()

import atexit
atexit.register(flush_rooms_to_store)

def generate_room_code() -> str:
    for _ in range(100):
        code = f"{secrets.randbelow(900000) + 100000}"
        if code not in ROOMS and f"RM-{code}" not in ROOMS:
            return code
    return f"{int(time.time()) % 1000000:06d}"

def get_room_token(request: Request, data: Optional[dict] = None) -> str:
    """Reads the caller's room member token from the X-Room-Token header or the JSON body."""
    token = request.headers.get("x-room-token") or ""
    if not token and isinstance(data, dict):
        token = str(data.get("member_token") or "")
    return token.strip()

def require_room_member(room: "MusicRoom", user_id: Optional[str], request: Request, data: Optional[dict] = None) -> str:
    """Raises 403 unless user_id is a room member holding a valid token. Returns user_id."""
    if not room.verify_member(user_id, get_room_token(request, data)):
        raise HTTPException(status_code=403, detail="Not authorized for this room. Please rejoin the room.")
    return str(user_id)

def room_member_display(room: "MusicRoom", user_id: str) -> Tuple[str, str]:
    """Name and avatar come from the server-side member record, never from the request."""
    member = room.participants.get(user_id) or {}
    return member.get("name") or "Member", member.get("avatar") or "🎧"

def clip_text(value: Any, limit: int) -> str:
    return str(value or "").strip()[:limit]

def get_room_by_id_or_code(key: str, auto_revive: bool = False) -> Optional[MusicRoom]:
    if not key:
        return None
    k = str(key).strip().upper()
    if k in ROOMS:
        return ROOMS[k]
    clean_k = k.replace("RM-", "")
    if clean_k in ROOMS:
        return ROOMS[clean_k]
    for r_id, r in ROOMS.items():
        if r.code == clean_k or r.id == k or r.code == k or r.id == f"RM-{clean_k}":
            return r
    if auto_revive and (k.startswith("RM-") or len(clean_k) == 6):
        room_id = k if k.startswith("RM-") else f"RM-{clean_k}"
        new_room = MusicRoom(
            room_id=room_id,
            name="Music Room",
            host_id="host_" + clean_k,
            host_name="Host",
            privacy="public"
        )
        ROOMS[room_id] = new_room
        ROOMS[clean_k] = new_room
        persist_rooms_to_disk()
        return new_room
    return None

ROOM_AWAY_SECONDS = 30  # how long a lost connection may take to come back
AWAY_TASKS: Dict[Tuple[str, str], "asyncio.Task"] = {}

def watch_absent_members(room: "MusicRoom"):
    """Starts a countdown for every member who has no open connection."""
    for member_id in list(room.participants):
        key = (room.id, member_id)
        if member_id not in room.connections and key not in AWAY_TASKS:
            task = asyncio.create_task(_drop_if_still_away(room, member_id))
            AWAY_TASKS[key] = task
            task.add_done_callback(lambda _t, k=key: AWAY_TASKS.pop(k, None))

async def _drop_if_still_away(room: "MusicRoom", member_id: str):
    await asyncio.sleep(ROOM_AWAY_SECONDS)
    if member_id in room.connections or member_id not in room.participants:
        return
    # With nobody else listening there is no one to take over, so the host keeps the room.
    if member_id == room.host_id and not room.connections:
        return
    if member_id == room.host_id and room.away_host_id is None:
        room.away_host_id = member_id
    room.away_members[member_id] = room.remove_member(member_id)
    persist_rooms_to_disk()
    await room.broadcast({
        "type": "member_left",
        "client_id": member_id,
        "member_count": len(room.participants),
        "room": room.to_dict()
    })

def seed_featured_rooms_if_empty():
    pass

# ----------------- ROOMS REST ENDPOINTS -----------------

@app.get("/api/rooms/list")
@app.head("/api/rooms/list")
def list_music_rooms(user_id: Optional[str] = None):
    seed_featured_rooms_if_empty()
    public_rooms = []
    friends_listening = []

    seen_ids = set()
    for r in ROOMS.values():
        if r.id in seen_ids:
            continue
        seen_ids.add(r.id)
        # Rooms everyone has left stay reachable by link but are not "live"
        if r.privacy == "public" and r.participants and (r.connections or time.time() - max(r.created_at, r.updated_at) < 120):
            public_rooms.append(r.to_summary())

    # Generate rich sample of friends currently in rooms
    friends_listening = []

    return {
        "success": True,
        "rooms": public_rooms,
        "total_active": len(public_rooms),
        "friends_listening": friends_listening
    }

@app.post("/api/rooms/create")
async def create_music_room(request: Request):
    data = await request.json()
    name = (data.get("name") or "").strip()
    host_id = clip_text(data.get("host_id"), 64) or secrets.token_hex(6)
    host_name = clip_text(data.get("host_name") or "Host", 40)
    host_avatar = data.get("host_avatar") or "🎧"
    privacy = data.get("privacy") or "public"
    mood = data.get("mood") or "chill"
    room_type = data.get("room_type") or "collaborative"
    passcode = (data.get("passcode") or "").strip()
    cover_url = (data.get("cover_url") or "").strip()

    code = generate_room_code()
    room_id = f"RM-{code}"
    room = MusicRoom(
        room_id=room_id,
        name=name or f"{host_name}'s {mood.title()} Room",
        host_id=host_id,
        host_name=host_name,
        host_avatar=host_avatar,
        privacy=privacy,
        mood=mood,
        room_type=room_type,
        passcode=passcode,
        cover_url=cover_url
    )

    if data.get("current_track"):
        room.current_track = data["current_track"]
        room.is_playing = bool(data.get("is_playing", True))
        room.position_ms = int(data.get("position_ms", 0))

    member_token = room.issue_member_token(host_id)
    ROOMS[room_id] = room
    ROOMS[code] = room
    persist_rooms_to_disk()

    # Dynamic join URL matching caller origin / cloud tunnel
    host_header = request.headers.get("x-forwarded-host") or request.headers.get("host")
    scheme = request.headers.get("x-forwarded-proto") or request.url.scheme
    if host_header:
        base_url = f"{scheme}://{host_header}"
    else:
        base_url = f"http://{get_local_ip()}:8080"
    join_url = f"{base_url}/?room={room_id}"
    return {
        "success": True,
        "room": room.to_dict(),
        "room_id": room_id,
        "invite_code": code,
        "join_url": join_url,
        "host_id": host_id,
        "member_token": member_token
    }

@app.get("/api/rooms/{room_id}")
@app.head("/api/rooms/{room_id}")
def get_music_room_details(room_id: str, request: Request, user_id: str = ""):
    room = get_room_by_id_or_code(room_id)
    if not room:
        raise HTTPException(status_code=404, detail="Music Room not found or ended")
    is_member = room.verify_member(user_id, get_room_token(request))
    if room.privacy == "private" and not is_member:
        return {"success": True, "room": room.to_summary()}
    return {"success": True, "room": room.to_dict()}

@app.post("/api/rooms/{room_id}/join")
async def join_music_room(room_id: str, request: Request):
    room = get_room_by_id_or_code(room_id)
    if not room:
        raise HTTPException(status_code=404, detail="Music Room not found")
    data = await request.json()
    user_id = clip_text(data.get("user_id"), 64) or secrets.token_hex(6)
    user_name = clip_text(data.get("user_name") or "Music Lover", 40)
    user_avatar = clip_text(data.get("user_avatar") or "🎵", 16)
    passcode = (data.get("passcode") or "").strip()
    presented_token = get_room_token(request, data)

    # An ID that already has a secret belongs to whoever holds that secret.
    # Without this, anyone could join as the host by sending the host's (public) ID.
    if room.has_member_secret(user_id):
        if not room.verify_member(user_id, presented_token):
            raise HTTPException(status_code=403, detail="This member ID is already in use. Rejoin from your original device.")
        member_token = presented_token
    else:
        if room.privacy == "private" and room.passcode:
            if not hmac.compare_digest(passcode.encode("utf-8"), room.passcode.encode("utf-8")):
                raise HTTPException(status_code=403, detail="Incorrect room passcode. Please check your invitation.")
        member_token = room.issue_member_token(user_id)

    room.away_members.pop(user_id, None)
    room.participants[user_id] = {
        "id": user_id,
        "name": user_name,
        "avatar": user_avatar,
        "role": "host" if user_id == room.host_id else "member",
        "is_dj": user_id == room.current_dj_id,
        "joined_at": time.time()
    }
    if room.host_id not in room.participants or user_id == room.away_host_id:
        # Everyone had left, or the host is back after losing connection
        room.set_host(user_id)
        room.away_host_id = None
    if user_id not in room.veto_tokens:
        room.veto_tokens[user_id] = 1

    join_msg = {
        "id": secrets.token_hex(4),
        "user_id": "system",
        "user_name": "Room Bot",
        "user_avatar": "🤖",
        "text": f"🎉 {user_name} joined the room!",
        "type": "system",
        "timestamp": time.time()
    }
    room.chat_messages.append(join_msg)

    await room.broadcast({
        "type": "member_joined",
        "participant": room.participants[user_id],
        "member_count": len(room.participants),
        "system_message": join_msg,
        "room": room.to_dict()
    })
    persist_rooms_to_disk()

    return {"success": True, "room": room.to_dict(), "user_id": user_id, "member_token": member_token}

@app.post("/api/rooms/{room_id}/leave")
async def leave_music_room(room_id: str, request: Request):
    room = get_room_by_id_or_code(room_id)
    if not room:
        raise HTTPException(status_code=404, detail="Music Room not found")
    data = await request.json()
    user_id = data.get("user_id")
    if not user_id or not room.verify_member(user_id, get_room_token(request, data)):
        return {"success": True}

    room.member_secret_hashes.pop(user_id, None)
    away_user = room.away_members.pop(user_id, None)
    if room.away_host_id == user_id:
        room.away_host_id = None
    room.connections.pop(user_id, None)
    left_user = room.remove_member(user_id) or away_user

    u_name = left_user.get("name", "Someone") if left_user else "Someone"
    leave_msg = {
        "id": secrets.token_hex(4),
        "user_id": "system",
        "user_name": "Room Bot",
        "user_avatar": "🤖",
        "text": f"👋 {u_name} left the room.",
        "type": "system",
        "timestamp": time.time()
    }
    room.chat_messages.append(leave_msg)

    persist_rooms_to_disk()
    await room.broadcast({
        "type": "member_left",
        "client_id": user_id,
        "member_count": len(room.participants),
        "system_message": leave_msg,
        "room": room.to_dict()
    })
    return {"success": True}

@app.post("/api/rooms/{room_id}/sync")
async def sync_music_room_playback(room_id: str, request: Request):
    room = get_room_by_id_or_code(room_id)
    if not room:
        raise HTTPException(status_code=404, detail="Music Room not found")
    data = await request.json()
    caller_id = data.get("caller_id") or data.get("client_id")
    require_room_member(room, caller_id, request, data)

    if not room.can_control(caller_id):
        raise HTTPException(status_code=403, detail="Only the Host or Active DJ can control playback.")

    room.apply_playback(data)
    scheduled_start = data.get("scheduled_start")
    if not scheduled_start:
        scheduled_start = (room.server_timestamp + 0.18) if room.is_playing else room.server_timestamp

    persist_rooms_to_disk()

    await room.broadcast({
        "type": "playback_synced",
        "current_track": room.current_track,
        "is_playing": room.is_playing,
        "position_ms": room.position_ms,
        "server_timestamp": room.server_timestamp,
        "scheduled_start": scheduled_start,
        "queue": room.queue,
        "current_dj_id": room.current_dj_id,
        "dj_remaining_tracks": room.dj_remaining_tracks
    }, exclude_client_id=caller_id)

    return {"success": True}

@app.post("/api/rooms/{room_id}/queue/add")
async def add_to_room_queue(room_id: str, request: Request):
    room = get_room_by_id_or_code(room_id)
    if not room:
        raise HTTPException(status_code=404, detail="Music Room not found")
    data = await request.json()
    track = data.get("track")
    if not track:
        raise HTTPException(status_code=400, detail="Missing track data")

    if not isinstance(track, dict):
        raise HTTPException(status_code=400, detail="Invalid track data")
    claimed = data.get("added_by") or {}
    adder_id = require_room_member(room, claimed.get("id") if isinstance(claimed, dict) else None, request, data)
    adder_name, adder_avatar = room_member_display(room, adder_id)
    added_by = {"id": adder_id, "name": adder_name, "avatar": adder_avatar}
    track["added_by"] = added_by

    # If nothing is currently playing, start playing this track immediately!
    if not room.current_track:
        room.current_track = track
        room.is_playing = True
        room.position_ms = 0
        room.server_timestamp = time.time()
        room.scheduled_start = room.server_timestamp + 0.18
    else:
        room.queue.append(track)
        if room.peacekeeper_mode:
            room.reorder_peacekeeper_queue()

    add_msg = {
        "id": secrets.token_hex(4),
        "user_id": "system",
        "user_name": "Room Bot",
        "user_avatar": "🎵",
        "text": f"🎶 {added_by.get('name', 'Member')} queued: {track.get('title', 'Song')}",
        "type": "system",
        "timestamp": time.time()
    }
    room.chat_messages.append(add_msg)

    persist_rooms_to_disk()
    await room.broadcast({
        "type": "queue_updated",
        "added_song": track,
        "queue": room.queue,
        "current_track": room.current_track,
        "is_playing": room.is_playing,
        "scheduled_start": getattr(room, "scheduled_start", room.server_timestamp),
        "server_timestamp": room.server_timestamp,
        "system_message": add_msg,
        "room": room.to_dict()
    })
    return {"success": True, "queue": room.queue, "current_track": room.current_track}

@app.post("/api/rooms/{room_id}/queue/vote-skip")
async def vote_skip_room_song(room_id: str, request: Request):
    room = get_room_by_id_or_code(room_id)
    if not room:
        raise HTTPException(status_code=404, detail="Music Room not found")
    data = await request.json()
    user_id = require_room_member(room, data.get("user_id"), request, data)
    # The host's and the DJ's phones both report the end of a song: only the first one counts.
    ended_id = data.get("track_id")
    if ended_id and str(ended_id) != str((room.current_track or {}).get("id")):
        return {"success": True, "skipped": False, "already_skipped": True, "current_track": room.current_track}
    is_host = (user_id == room.host_id) or (user_id == room.current_dj_id)

    should_skip = is_host
    if user_id:
        room.votes_to_skip.add(user_id)
        votes_needed = max(1, (len(room.participants) + 1) // 2)
        if len(room.votes_to_skip) >= votes_needed:
            should_skip = True

    if should_skip:
        room.votes_to_skip.clear()
        if room.current_track:
            room.history.append(room.current_track)
        if room.queue:
            room.current_track = room.queue.pop(0)
            room.position_ms = 0
            room.is_playing = True
            room.server_timestamp = time.time()
            room.scheduled_start = room.server_timestamp + 0.18
        else:
            room.current_track = None
            room.position_ms = 0
            room.is_playing = False
            room.server_timestamp = time.time()
            room.scheduled_start = room.server_timestamp

        skip_msg = {
            "id": secrets.token_hex(4),
            "user_id": "system",
            "user_name": "Room Bot",
            "user_avatar": "⏭️",
            "text": "⏭️ Track skipped by room vote!",
            "type": "system",
            "timestamp": time.time()
        }
        room.chat_messages.append(skip_msg)

        persist_rooms_to_disk()
        await room.broadcast({
            "type": "track_skipped",
            "current_track": room.current_track,
            "queue": room.queue,
            "scheduled_start": room.scheduled_start,
            "server_timestamp": room.server_timestamp,
            "system_message": skip_msg,
            "room": room.to_dict()
        })
        return {"success": True, "skipped": True, "current_track": room.current_track}
    else:
        votes_needed = max(1, (len(room.participants) + 1) // 2)
        persist_rooms_to_disk()
        await room.broadcast({
            "type": "vote_skip_updated",
            "votes": len(room.votes_to_skip),
            "needed": votes_needed
        })
        return {"success": True, "skipped": False, "votes": len(room.votes_to_skip), "needed": votes_needed}

@app.post("/api/rooms/{room_id}/queue/reorder")
async def reorder_room_queue(room_id: str, request: Request):
    room = get_room_by_id_or_code(room_id)
    if not room:
        raise HTTPException(status_code=404, detail="Music Room not found")
    data = await request.json()
    from_idx = int(data.get("from_index", -1))
    to_idx = int(data.get("to_index", -1))
    caller_id = require_room_member(room, data.get("caller_id"), request, data)

    if not room.can_control(caller_id):
        raise HTTPException(status_code=403, detail="Permission denied to reorder queue.")

    if 0 <= from_idx < len(room.queue) and 0 <= to_idx < len(room.queue):
        item = room.queue.pop(from_idx)
        room.queue.insert(to_idx, item)
        persist_rooms_to_disk()
        await room.broadcast({
            "type": "queue_updated",
            "queue": room.queue,
            "current_track": room.current_track,
            "is_playing": room.is_playing,
            "room": room.to_dict()
        })
        return {"success": True, "queue": room.queue}
    raise HTTPException(status_code=400, detail="Invalid queue indices")

@app.post("/api/rooms/{room_id}/queue/remove")
async def remove_from_room_queue(room_id: str, request: Request):
    room = get_room_by_id_or_code(room_id)
    if not room:
        raise HTTPException(status_code=404, detail="Music Room not found")
    data = await request.json()
    index = int(data.get("index", -1))
    caller_id = require_room_member(room, data.get("caller_id"), request, data)

    if 0 <= index < len(room.queue):
        target_item = room.queue[index]
        item_author = target_item.get("added_by", {}).get("id")
        if not room.can_control(caller_id) and caller_id != item_author:
            raise HTTPException(status_code=403, detail="Permission denied to remove this song.")
        
        removed = room.queue.pop(index)
        persist_rooms_to_disk()
        await room.broadcast({
            "type": "queue_updated",
            "queue": room.queue,
            "current_track": room.current_track,
            "is_playing": room.is_playing,
            "room": room.to_dict()
        })
        return {"success": True, "removed": removed}
    raise HTTPException(status_code=400, detail="Invalid index")

@app.post("/api/rooms/{room_id}/queue/prev")
async def play_prev_room_song(room_id: str, request: Request):
    room = get_room_by_id_or_code(room_id)
    if not room:
        raise HTTPException(status_code=404, detail="Music Room not found")
    data = await request.json()
    caller_id = require_room_member(room, data.get("caller_id"), request, data)

    if not room.can_control(caller_id):
        raise HTTPException(status_code=403, detail="Permission denied to rewind.")

    if room.history:
        prev_track = room.history.pop()
        if room.current_track:
            room.queue.insert(0, room.current_track)
        room.current_track = prev_track
        room.votes_to_skip.clear()
        room.position_ms = 0
        room.is_playing = True
        room.server_timestamp = time.time()
        room.scheduled_start = room.server_timestamp + 0.18
        
        persist_rooms_to_disk()
        await room.broadcast({
            "type": "playback_synced",
            "current_track": room.current_track,
            "is_playing": True,
            "position_ms": 0,
            "server_timestamp": room.server_timestamp,
            "scheduled_start": room.scheduled_start,
            "queue": room.queue,
            "room": room.to_dict()
        })
        return {"success": True, "current_track": room.current_track}
    else:
        # Rewind to start
        room.position_ms = 0
        room.server_timestamp = time.time()
        room.scheduled_start = room.server_timestamp + 0.18
        persist_rooms_to_disk()
        await room.broadcast({
            "type": "playback_synced",
            "current_track": room.current_track,
            "is_playing": room.is_playing,
            "position_ms": 0,
            "server_timestamp": room.server_timestamp,
            "scheduled_start": room.scheduled_start,
            "room": room.to_dict()
        })
        return {"success": True, "rewound": True}

@app.post("/api/rooms/{room_id}/control/dj")
async def transfer_room_dj(room_id: str, request: Request):
    room = get_room_by_id_or_code(room_id)
    if not room:
        raise HTTPException(status_code=404, detail="Music Room not found")
    data = await request.json()
    caller_id = require_room_member(room, data.get("caller_id"), request, data)
    target_id = data.get("target_id") or room.host_id
    revoke = bool(data.get("revoke", False))

    if caller_id != room.host_id:
        raise HTTPException(status_code=403, detail="Only the room host can appoint Guest DJs.")

    if revoke or target_id == room.host_id:
        room.current_dj_id = room.host_id
        room.current_dj_name = room.host_name
        room.current_dj_avatar = room.host_avatar
        room.dj_remaining_tracks = 0
    else:
        target_member = room.participants.get(target_id)
        if not target_member:
            raise HTTPException(status_code=404, detail="Member not found in room")
        room.current_dj_id = target_id
        room.current_dj_name = target_member["name"]
        room.current_dj_avatar = target_member.get("avatar", "🎧")
        room.dj_remaining_tracks = int(data.get("duration_tracks", 0))

    # Update participant dj flags
    for p_id, p in room.participants.items():
        p["is_dj"] = (p_id == room.current_dj_id)

    dj_msg = {
        "id": secrets.token_hex(4),
        "user_id": "system",
        "user_name": "Room Bot",
        "user_avatar": "🎧",
        "text": f"🎧 {room.current_dj_name} is now the Active DJ!",
        "type": "system",
        "timestamp": time.time()
    }
    room.chat_messages.append(dj_msg)

    persist_rooms_to_disk()
    await room.broadcast({
        "type": "dj_changed",
        "current_dj_id": room.current_dj_id,
        "current_dj_name": room.current_dj_name,
        "current_dj_avatar": room.current_dj_avatar,
        "dj_remaining_tracks": room.dj_remaining_tracks,
        "system_message": dj_msg,
        "room": room.to_dict()
    })
    return {"success": True, "room": room.to_dict()}

@app.post("/api/rooms/{room_id}/control/mystery-dj")
async def select_mystery_dj(room_id: str, request: Request):
    room = get_room_by_id_or_code(room_id)
    if not room:
        raise HTTPException(status_code=404, detail="Music Room not found")
    data = await request.json()
    caller_id = require_room_member(room, data.get("caller_id"), request, data)
    if caller_id != room.host_id:
        raise HTTPException(status_code=403, detail="Only the host can activate Mystery DJ.")

    candidates = [p for p in room.participants.values() if p["id"] != room.current_dj_id]
    if not candidates:
        candidates = list(room.participants.values())
    if not candidates:
        raise HTTPException(status_code=400, detail="No members available for Mystery DJ")

    selected = secrets.choice(candidates)
    room.current_dj_id = selected["id"]
    room.current_dj_name = selected["name"]
    room.current_dj_avatar = selected.get("avatar", "🎲")
    room.dj_remaining_tracks = 3 # Mystery DJ gets 3 songs!

    for p_id, p in room.participants.items():
        p["is_dj"] = (p_id == room.current_dj_id)

    mystery_msg = {
        "id": secrets.token_hex(4),
        "user_id": "system",
        "user_name": "Mystery DJ Bot",
        "user_avatar": "🎲",
        "text": f"🎲 Mystery DJ selected: {selected['name']} controls the next 3 songs!",
        "type": "system",
        "timestamp": time.time()
    }
    room.chat_messages.append(mystery_msg)

    persist_rooms_to_disk()
    await room.broadcast({
        "type": "mystery_dj_selected",
        "current_dj_id": room.current_dj_id,
        "current_dj_name": room.current_dj_name,
        "current_dj_avatar": room.current_dj_avatar,
        "dj_remaining_tracks": 3,
        "system_message": mystery_msg,
        "room": room.to_dict()
    })
    return {"success": True, "room": room.to_dict()}

SONG_BATTLE_SECONDS = 45
BATTLE_TASKS: set = set()  # keeps the timers from being garbage collected

async def finish_song_battle(room: "MusicRoom", battle_id: str, delay: float = 0):
    """When time is up, the song with the most votes plays next. No votes: nothing is queued."""
    await asyncio.sleep(delay)
    battle = room.active_battle
    if not battle or battle["id"] != battle_id:
        return
    room.active_battle = None
    a, b = len(battle["votes_a"]), len(battle["votes_b"])
    winner_key = None
    if a or b:
        winner_key = "a" if a > b else "b" if b > a else random.choice("ab")
    winner = battle[f"track_{winner_key}"] if winner_key else None

    if not winner:
        text = "⚔️ The song battle ended without any votes."
    else:
        text = f"🏆 {winner.get('title', 'Song')} wins the battle {max(a, b)}–{min(a, b)} and plays next!"
        if a == b:
            text = f"🏆 It's a tie! {winner.get('title', 'Song')} was picked at random and plays next."
        room.queue = [t for t in room.queue if t.get("id") != winner["id"]]
        if not room.current_track:
            room.current_track = winner
            room.is_playing = True
            room.position_ms = 0
            room.server_timestamp = time.time()
            room.scheduled_start = room.server_timestamp + 0.18
        else:
            room.queue.insert(0, winner)
    message = {
        "id": secrets.token_hex(4),
        "user_id": "system",
        "user_name": "Battle Arena",
        "user_avatar": "🏆",
        "text": text,
        "type": "battle",
        "timestamp": time.time()
    }
    room.chat_messages.append(message)
    persist_rooms_to_disk()
    await room.broadcast({"type": "battle_ended", "battle": battle, "winner": winner_key})
    await room.broadcast({
        "type": "queue_updated",
        "queue": room.queue,
        "current_track": room.current_track,
        "is_playing": room.is_playing,
        "scheduled_start": getattr(room, "scheduled_start", room.server_timestamp),
        "server_timestamp": room.server_timestamp,
        "system_message": message,
        "room": room.to_dict()
    })

@app.post("/api/rooms/{room_id}/battle/start")
async def start_song_battle(room_id: str, request: Request):
    room = get_room_by_id_or_code(room_id)
    if not room:
        raise HTTPException(status_code=404, detail="Music Room not found")
    data = await request.json()
    caller_id = require_room_member(room, data.get("caller_id"), request, data)
    if not room.can_control(caller_id):
        raise HTTPException(status_code=403, detail="Only the Host or Active DJ can start a song battle.")
    track_a = data.get("track_a")
    track_b = data.get("track_b")
    if not isinstance(track_a, dict) or not isinstance(track_b, dict) or not track_a.get("id") or not track_b.get("id"):
        raise HTTPException(status_code=400, detail="Song battle requires two tracks")
    if track_a["id"] == track_b["id"]:
        raise HTTPException(status_code=400, detail="Pick two different songs")
    if room.active_battle and time.time() < room.active_battle["created_at"] + room.active_battle["duration_seconds"]:
        raise HTTPException(status_code=409, detail="A song battle is already running")

    battle_id = secrets.token_hex(4)
    room.active_battle = {
        "id": battle_id,
        "track_a": track_a,
        "track_b": track_b,
        "votes_a": [],
        "votes_b": [],
        "created_at": time.time(),
        "duration_seconds": SONG_BATTLE_SECONDS
    }

    battle_msg = {
        "id": secrets.token_hex(4),
        "user_id": "system",
        "user_name": "Battle Arena",
        "user_avatar": "⚔️",
        "text": f"⚔️ SONG BATTLE: {track_a.get('title')} vs {track_b.get('title')}! Vote now!",
        "type": "battle",
        "timestamp": time.time()
    }
    room.chat_messages.append(battle_msg)

    await room.broadcast({
        "type": "battle_started",
        "battle": room.active_battle,
        "system_message": battle_msg
    })
    task = asyncio.create_task(finish_song_battle(room, battle_id, SONG_BATTLE_SECONDS))
    BATTLE_TASKS.add(task)
    task.add_done_callback(BATTLE_TASKS.discard)
    return {"success": True, "battle": room.active_battle}

@app.post("/api/rooms/{room_id}/battle/vote")
async def vote_song_battle(room_id: str, request: Request):
    room = get_room_by_id_or_code(room_id)
    if not room or not room.active_battle:
        raise HTTPException(status_code=400, detail="No active song battle in this room")
    data = await request.json()
    user_id = require_room_member(room, data.get("user_id"), request, data)
    choice = str(data.get("choice") or "").lower()
    if choice not in ("a", "b"):
        raise HTTPException(status_code=400, detail="Vote for song a or b")

    # Remove previous vote from user
    if user_id in room.active_battle["votes_a"]:
        room.active_battle["votes_a"].remove(user_id)
    if user_id in room.active_battle["votes_b"]:
        room.active_battle["votes_b"].remove(user_id)

    if choice == "a":
        room.active_battle["votes_a"].append(user_id)
    elif choice == "b":
        room.active_battle["votes_b"].append(user_id)

    total_votes = len(room.active_battle["votes_a"]) + len(room.active_battle["votes_b"])
    pct_a = round((len(room.active_battle["votes_a"]) / max(total_votes, 1)) * 100)
    pct_b = 100 - pct_a if total_votes > 0 else 50

    await room.broadcast({
        "type": "battle_voted",
        "battle": room.active_battle,
        "votes_a_count": len(room.active_battle["votes_a"]),
        "votes_b_count": len(room.active_battle["votes_b"]),
        "pct_a": pct_a,
        "pct_b": pct_b
    })
    return {"success": True, "battle": room.active_battle, "pct_a": pct_a, "pct_b": pct_b}

@app.post("/api/rooms/{room_id}/mood")
async def change_room_mood(room_id: str, request: Request):
    room = get_room_by_id_or_code(room_id)
    if not room:
        raise HTTPException(status_code=404, detail="Music Room not found")
    data = await request.json()
    caller_id = require_room_member(room, data.get("caller_id"), request, data)
    if not room.can_control(caller_id):
        raise HTTPException(status_code=403, detail="Only the Host or Active DJ can change the mood.")
    new_mood = clip_text(data.get("mood") or "chill", 20).lower()
    if new_mood not in {"chill", "party", "romantic", "focus", "sad", "custom"}:
        raise HTTPException(status_code=400, detail="Unknown mood")
    room.mood = new_mood

    mood_msg = {
        "id": secrets.token_hex(4),
        "user_id": "system",
        "user_name": "Room Bot",
        "user_avatar": "✨",
        "text": f"✨ Room mood switched to {new_mood.upper()}!",
        "type": "system",
        "timestamp": time.time()
    }
    room.chat_messages.append(mood_msg)

    persist_rooms_to_disk()
    await room.broadcast({
        "type": "mood_changed",
        "mood": room.mood,
        "system_message": mood_msg
    })
    return {"success": True, "mood": room.mood}

@app.post("/api/rooms/{room_id}/chat")
async def send_room_chat_message(room_id: str, request: Request):
    room = get_room_by_id_or_code(room_id)
    if not room:
        raise HTTPException(status_code=404, detail="Music Room not found")
    data = await request.json()
    sender_id = require_room_member(room, data.get("user_id"), request, data)
    sender_name, sender_avatar = room_member_display(room, sender_id)
    msg_type = data.get("type") if data.get("type") in ("message", "recommendation") else "message"
    msg_id = secrets.token_hex(4)
    msg = {
        "id": msg_id,
        "user_id": sender_id,
        "user_name": sender_name,
        "user_avatar": sender_avatar,
        "text": clip_text(data.get("text"), 500),
        "type": msg_type, # 'message' or 'recommendation'
        "song": data.get("song") if isinstance(data.get("song"), dict) else None,
        "timestamp": time.time()
    }
    room.chat_messages.append(msg)
    await room.broadcast({
        "type": "chat_message",
        "message": msg
    })
    return {"success": True, "message": msg}

@app.post("/api/rooms/{room_id}/reaction")
async def send_room_reaction(room_id: str, request: Request):
    room = get_room_by_id_or_code(room_id)
    if not room:
        raise HTTPException(status_code=404, detail="Music Room not found")
    data = await request.json()
    sender_id = require_room_member(room, data.get("user_id"), request, data)
    sender_name, _ = room_member_display(room, sender_id)
    emoji = clip_text(data.get("emoji") or "❤️", 8)
    rx_id = secrets.token_hex(4)

    await room.broadcast({
        "type": "reaction",
        "emoji": emoji,
        "sender_name": sender_name,
        "id": rx_id
    })
    return {"success": True}

@app.post("/api/rooms/{room_id}/memories/save")
async def save_room_memories_as_playlist(room_id: str, request: Request):
    room = get_room_by_id_or_code(room_id)
    if not room:
        raise HTTPException(status_code=404, detail="Music Room not found")
    try:
        data = await request.json()
    except Exception:
        data = {}
    require_room_member(room, (data or {}).get("user_id"), request, data)

    songs_to_save = list(room.history)
    if room.current_track and (not songs_to_save or songs_to_save[-1].get("id") != room.current_track.get("id")):
        songs_to_save.append(room.current_track)

    if not songs_to_save:
        raise HTTPException(status_code=400, detail="No songs played in this room session yet.")

    playlist_id = f"custom_pl_room_{int(time.time() * 1000)}"
    playlist_name = f"🎧 {room.name} Memories"
    pl_obj = {
        "id": playlist_id,
        "name": playlist_name,
        "description": f"Saved Room Memories session from '{room.name}' ({len(songs_to_save)} tracks)",
        "cover_url": songs_to_save[0].get("cover_url", ""),
        "created_at": int(time.time() * 1000),
        "track_count": len(songs_to_save),
        "songs": songs_to_save
    }
    return {"success": True, "playlist": pl_obj, "count": len(songs_to_save)}

@app.get("/api/rooms/{room_id}/history")
def get_room_listening_history(room_id: str, request: Request, user_id: str = ""):
    room = get_room_by_id_or_code(room_id)
    if not room:
        raise HTTPException(status_code=404, detail="Music Room not found")
    if room.privacy == "private":
        require_room_member(room, user_id, request)
    return {"success": True, "history": room.history, "current_track": room.current_track}

# ----------------- REAL-TIME WEBSOCKET ENDPOINTS -----------------

@app.websocket("/ws/room/{room_id}/{client_id}")
async def room_websocket_endpoint(websocket: WebSocket, room_id: str, client_id: str):
    await websocket.accept()
    room = get_room_by_id_or_code(room_id)
    if not room:
        await websocket.send_json({"type": "error", "message": "Music room not found"})
        await websocket.close()
        return
    if not room.verify_member(client_id, websocket.query_params.get("token", "")):
        await websocket.send_json({"type": "error", "message": "Not authorized for this room. Please rejoin."})
        await websocket.close(code=4403)
        return

    room.connections[client_id] = websocket
    returned = room.away_members.pop(client_id, None)
    if returned and client_id not in room.participants:
        room.participants[client_id] = returned
        returned["role"], returned["is_dj"] = "member", False
        if client_id == room.away_host_id or room.host_id not in room.participants:
            room.set_host(client_id)
            room.away_host_id = None
        persist_rooms_to_disk()
        await room.broadcast({
            "type": "member_joined",
            "participant": returned,
            "member_count": len(room.participants),
            "room": room.to_dict()
        }, exclude_client_id=client_id)
    watch_absent_members(room)
    await websocket.send_json({
        "type": "init_state",
        "room": room.to_dict(),
        "client_id": client_id
    })

    try:
        while True:
            try:
                data = await websocket.receive_json()
            except (ValueError, json.JSONDecodeError):
                # Client sent non-JSON text — ignore and continue
                continue
            msg_type = data.get("type")
            if msg_type == "ping":
                await websocket.send_json({"type": "pong", "server_timestamp": time.time()})
            elif msg_type == "ntp_ping":
                t1 = time.time()
                await websocket.send_json({
                    "type": "ntp_pong",
                    "t0": data.get("t0", 0),
                    "t1": t1,
                    "t2": time.time()
                })
            elif msg_type == "reaction":
                await room.broadcast({
                    "type": "reaction",
                    "emoji": clip_text(data.get("emoji") or "❤️", 8),
                    "sender_name": room_member_display(room, client_id)[0],
                    "id": secrets.token_hex(4)
                })
            elif msg_type == "sync_position":
                if room.can_control(client_id):
                    room.apply_playback({"position_ms": 0, "is_playing": True, **data})
                    scheduled_start = data.get("scheduled_start")
                    if not scheduled_start:
                        scheduled_start = (room.server_timestamp + 0.18) if room.is_playing else room.server_timestamp
                    await room.broadcast({
                        "type": "playback_synced",
                        "position_ms": room.position_ms,
                        "is_playing": room.is_playing,
                        "server_timestamp": room.server_timestamp,
                        "scheduled_start": scheduled_start,
                        "current_track": room.current_track,
                        "queue": room.queue
                    }, exclude_client_id=client_id)
                    persist_rooms_to_disk()
            elif msg_type in ("chat", "message", "recommendation"):  # app versions up to 4 send the last two
                kind = data.get("message_type") or msg_type
                ws_name, ws_avatar = room_member_display(room, client_id)
                msg = {
                    "id": secrets.token_hex(4),
                    "user_id": client_id,
                    "user_name": ws_name,
                    "user_avatar": ws_avatar,
                    "text": clip_text(data.get("text"), 500),
                    "type": kind if kind in ("message", "recommendation") else "message",
                    "song": data.get("song") if isinstance(data.get("song"), dict) else None,
                    "timestamp": time.time()
                }
                room.chat_messages.append(msg)
                await room.broadcast({"type": "chat_message", "message": msg})
    except WebSocketDisconnect:
        pass
    except Exception as e:
        import traceback
        traceback.print_exc()
    finally:
        if room.connections.get(client_id) is not websocket:
            return  # they reconnected already: this is only the old connection closing
        room.connections.pop(client_id, None)
        try:
            watch_absent_members(room)  # a short network drop does not remove anyone
        except RuntimeError:
            pass  # server shutting down

# Legacy Jam compatibility endpoints
@app.post("/api/jam/create")
async def legacy_jam_create(request: Request):
    return await create_music_room(request)

@app.get("/api/jam/{code}")
def legacy_jam_get(code: str, request: Request, user_id: str = ""):
    return get_music_room_details(code, request, user_id)

@app.post("/api/jam/{code}/join")
async def legacy_jam_join(code: str, request: Request):
    return await join_music_room(code, request)

@app.post("/api/jam/{code}/sync")
async def legacy_jam_sync(code: str, request: Request):
    return await sync_music_room_playback(code, request)

@app.post("/api/jam/{code}/vote-skip")
async def legacy_jam_vote_skip(code: str, request: Request):
    return await vote_skip_room_song(code, request)

@app.post("/api/jam/{code}/reaction")
async def legacy_jam_reaction(code: str, request: Request):
    return await send_room_reaction(code, request)

@app.websocket("/ws/jam/{code}/{client_id}")
async def legacy_jam_ws(websocket: WebSocket, code: str, client_id: str):
    await room_websocket_endpoint(websocket, code, client_id)



# Mount web app assets & static folder
os.makedirs(STATIC_DIR, exist_ok=True)
WEB_ASSETS_DIR = os.path.join(BASE_DIR, "android_project", "app", "src", "main", "assets")

@app.get("/")
@app.head("/")
def serve_web_app_root():
    index_file = os.path.join(WEB_ASSETS_DIR, "index.html")
    if os.path.exists(index_file):
        return FileResponse(index_file, media_type="text/html")
    return {"status": "ok", "app": "Musiqora Android Backend", "apk": "/Musiqora.apk"}

if os.path.exists(WEB_ASSETS_DIR):
    app.mount("/", StaticFiles(directory=WEB_ASSETS_DIR), name="web_assets")

if __name__ == "__main__":
    import uvicorn
    import socket
    port = int(os.environ.get("PORT", 8080))
    try:
        sock = socket.socket(socket.AF_INET6, socket.SOCK_STREAM)
        sock.setsockopt(socket.IPPROTO_IPV6, socket.IPV6_V6ONLY, 0)
        sock.bind(('::', port))
        sock.listen(128)
        config = uvicorn.Config("server:app", host=None, port=None, log_level="info")
        server = uvicorn.Server(config)
        server.run(sockets=[sock])
    except Exception as e:
        uvicorn.run("server:app", host="0.0.0.0", port=port)
