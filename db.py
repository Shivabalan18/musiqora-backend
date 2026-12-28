"""Database access for Musiqora: PostgreSQL when DATABASE_URL is set, SQLite otherwise.

The server's queries are written once, in SQLite style (``?`` placeholders,
``CURRENT_TIMESTAMP``). On PostgreSQL they are translated here, so call sites
don't need to know which database is in use.

Timestamps are stored as UTC text ("YYYY-MM-DD HH:MM:SS"), the same format
SQLite uses, so code that reads them behaves the same on both databases.
"""
import os
import re
import sqlite3
import threading
from typing import Any, Optional, Sequence

_POOL = None
_POOL_LOCK = threading.Lock()

# Same text format SQLite's CURRENT_TIMESTAMP produces.
_PG_NOW_TEXT = "to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')"


def database_url() -> str:
    return (os.environ.get("DATABASE_URL") or "").strip()


def is_postgres() -> bool:
    return database_url().startswith(("postgres://", "postgresql://"))


def translate_sql(sql: str) -> str:
    """Converts SQLite-style SQL to PostgreSQL: ``?`` -> ``%s``, CURRENT_TIMESTAMP -> UTC text.

    Assumes no literal ``?`` or ``%`` inside quoted strings, which holds for this app's queries.
    """
    sql = sql.replace("%", "%%").replace("?", "%s")
    return re.sub(r"\bCURRENT_TIMESTAMP\b", _PG_NOW_TEXT, sql)


def _get_pool():
    global _POOL
    if _POOL is None:
        with _POOL_LOCK:
            if _POOL is None:
                from psycopg_pool import ConnectionPool
                _POOL = ConnectionPool(
                    database_url(),
                    min_size=1,
                    max_size=int(os.environ.get("DATABASE_POOL_SIZE", "10")),
                    # Fail with an error instead of hanging forever if connections run out.
                    timeout=15,
                    # Free databases sleep and drop connections: test each one before using it.
                    check=ConnectionPool.check_connection,
                    max_idle=240,
                    open=True,
                )
    return _POOL


def close_pool():
    global _POOL
    with _POOL_LOCK:
        if _POOL is not None:
            _POOL.close()
            _POOL = None


class _PgCursor:
    def __init__(self, cursor):
        self._cursor = cursor

    def execute(self, sql: str, params: Sequence[Any] = ()):
        self._cursor.execute(translate_sql(sql), tuple(params))
        return self

    def executemany(self, sql: str, seq_of_params):
        self._cursor.executemany(translate_sql(sql), [tuple(p) for p in seq_of_params])
        return self

    def fetchone(self):
        return self._cursor.fetchone()

    def fetchall(self):
        return self._cursor.fetchall()

    @property
    def rowcount(self) -> int:
        return self._cursor.rowcount


class _PgConnection:
    """Looks like a sqlite3 connection. close() returns the connection to the pool.

    Some server code paths raise before calling close(); __del__ returns the
    connection anyway so the pool can't slowly run dry.
    """

    def __init__(self, pool):
        self._pool = pool
        self._conn = pool.getconn()

    def cursor(self) -> _PgCursor:
        return _PgCursor(self._conn.cursor())

    def execute(self, sql: str, params: Sequence[Any] = ()) -> _PgCursor:
        return self.cursor().execute(sql, params)

    def commit(self):
        self._conn.commit()

    def rollback(self):
        self._conn.rollback()

    def close(self):
        conn, self._conn = self._conn, None
        if conn is not None:
            try:
                conn.rollback()  # discard anything not committed
            except Exception:
                pass
            self._pool.putconn(conn)

    def __del__(self):
        try:
            self.close()
        except Exception:
            pass

    def __enter__(self):
        return self

    def __exit__(self, exc_type, exc, tb):
        if exc_type is None:
            self.commit()
        self.close()


def connect(sqlite_path: str):
    """Opens a connection: pooled PostgreSQL if DATABASE_URL is set, else SQLite at sqlite_path."""
    if is_postgres():
        return _PgConnection(_get_pool())
    conn = sqlite3.connect(sqlite_path, timeout=10.0)
    conn.execute("PRAGMA journal_mode = WAL")
    conn.execute("PRAGMA busy_timeout = 5000")
    conn.execute("PRAGMA synchronous = NORMAL")
    return conn


# --------------------------------------------------------------------------
# Schema
# --------------------------------------------------------------------------

_SQLITE_SCHEMA = [
    '''CREATE TABLE IF NOT EXISTS users (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        username TEXT UNIQUE NOT NULL,
        email TEXT UNIQUE NOT NULL,
        password_hash TEXT NOT NULL,
        salt TEXT NOT NULL,
        display_name TEXT,
        avatar_url TEXT DEFAULT '',
        tier TEXT DEFAULT 'VIP Hi-Fi',
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )''',
    '''CREATE TABLE IF NOT EXISTS sessions (
        token TEXT PRIMARY KEY,
        user_id INTEGER NOT NULL,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        expires_at TIMESTAMP,
        FOREIGN KEY (user_id) REFERENCES users(id)
    )''',
    '''CREATE TABLE IF NOT EXISTS shared_playlists (
        share_code TEXT PRIMARY KEY,
        playlist_id TEXT,
        name TEXT NOT NULL,
        description TEXT DEFAULT '',
        cover_url TEXT DEFAULT '',
        songs TEXT DEFAULT '[]',
        owner_id INTEGER,
        owner_name TEXT DEFAULT '',
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )''',
    '''CREATE TABLE IF NOT EXISTS user_library (
        user_id INTEGER PRIMARY KEY,
        liked_songs TEXT DEFAULT '[]',
        custom_playlists TEXT DEFAULT '[]',
        recent_searches TEXT DEFAULT '[]',
        deleted_playlist_ids TEXT DEFAULT '[]',
        unliked_songs TEXT DEFAULT '[]',
        liked_tracks TEXT DEFAULT '{}',
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (user_id) REFERENCES users(id)
    )''',
    '''CREATE TABLE IF NOT EXISTS user_preferences (
        user_id TEXT PRIMARY KEY,
        data TEXT NOT NULL DEFAULT '{}',
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )''',
    '''CREATE TABLE IF NOT EXISTS room_state (
        room_id TEXT PRIMARY KEY,
        data TEXT NOT NULL,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )''',
]

# Columns added after the first release. SQLite has no "ADD COLUMN IF NOT EXISTS",
# so each is tried and "duplicate column" errors are ignored.
_SQLITE_ADDED_COLUMNS = [
    "ALTER TABLE user_library ADD COLUMN recent_searches TEXT DEFAULT '[]'",
    "ALTER TABLE user_library ADD COLUMN deleted_playlist_ids TEXT DEFAULT '[]'",
    "ALTER TABLE user_library ADD COLUMN unliked_songs TEXT DEFAULT '[]'",
    "ALTER TABLE user_library ADD COLUMN liked_tracks TEXT DEFAULT '{}'",
    "ALTER TABLE users ADD COLUMN auth_provider TEXT DEFAULT 'password'",
    "ALTER TABLE sessions ADD COLUMN expires_at TIMESTAMP",
]

_PG_NOW_DEFAULT = f"DEFAULT ({_PG_NOW_TEXT})"

_PG_SCHEMA = [
    f'''CREATE TABLE IF NOT EXISTS users (
        id BIGSERIAL PRIMARY KEY,
        username TEXT UNIQUE NOT NULL,
        email TEXT UNIQUE NOT NULL,
        password_hash TEXT NOT NULL,
        salt TEXT NOT NULL,
        display_name TEXT,
        avatar_url TEXT DEFAULT '',
        tier TEXT DEFAULT 'VIP Hi-Fi',
        auth_provider TEXT DEFAULT 'password',
        created_at TEXT {_PG_NOW_DEFAULT}
    )''',
    f'''CREATE TABLE IF NOT EXISTS sessions (
        token TEXT PRIMARY KEY,
        user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        created_at TEXT {_PG_NOW_DEFAULT},
        expires_at TEXT
    )''',
    'CREATE INDEX IF NOT EXISTS sessions_user_id_idx ON sessions (user_id)',
    f'''CREATE TABLE IF NOT EXISTS shared_playlists (
        share_code TEXT PRIMARY KEY,
        playlist_id TEXT,
        name TEXT NOT NULL,
        description TEXT DEFAULT '',
        cover_url TEXT DEFAULT '',
        songs TEXT DEFAULT '[]',
        owner_id BIGINT,
        owner_name TEXT DEFAULT '',
        created_at TEXT {_PG_NOW_DEFAULT}
    )''',
    f'''CREATE TABLE IF NOT EXISTS user_library (
        user_id BIGINT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
        liked_songs TEXT DEFAULT '[]',
        custom_playlists TEXT DEFAULT '[]',
        recent_searches TEXT DEFAULT '[]',
        deleted_playlist_ids TEXT DEFAULT '[]',
        unliked_songs TEXT DEFAULT '[]',
        liked_tracks TEXT DEFAULT '{{}}',
        updated_at TEXT {_PG_NOW_DEFAULT}
    )''',
    "ALTER TABLE user_library ADD COLUMN IF NOT EXISTS unliked_songs TEXT DEFAULT '[]'",
    "ALTER TABLE user_library ADD COLUMN IF NOT EXISTS liked_tracks TEXT DEFAULT '{}'",
    f'''CREATE TABLE IF NOT EXISTS user_preferences (
        user_id TEXT PRIMARY KEY,
        data TEXT NOT NULL DEFAULT '{{}}',
        updated_at TEXT {_PG_NOW_DEFAULT}
    )''',
    f'''CREATE TABLE IF NOT EXISTS room_state (
        room_id TEXT PRIMARY KEY,
        data TEXT NOT NULL,
        updated_at TEXT {_PG_NOW_DEFAULT}
    )''',
]

ALL_TABLES = ["sessions", "user_library", "shared_playlists", "user_preferences", "room_state", "users"]


def init_schema(conn) -> None:
    """Creates any missing tables and columns. Safe to run on every start."""
    if isinstance(conn, _PgConnection):
        # PostgreSQL DDL is sent untranslated: it is already written for PostgreSQL.
        cur = conn._conn.cursor()
        for stmt in _PG_SCHEMA:
            cur.execute(stmt)
        conn.commit()
        return
    c = conn.cursor()
    for stmt in _SQLITE_SCHEMA:
        c.execute(stmt)
    for stmt in _SQLITE_ADDED_COLUMNS:
        try:
            c.execute(stmt)
        except sqlite3.OperationalError:
            pass  # column already exists
    conn.commit()
