"""Copy Musiqora data from a SQLite file into PostgreSQL.

Usage:
    DATABASE_URL=postgresql://... python scripts/migrate_sqlite_to_postgres.py [path/to/musiqora_auth.db]

Safe to run more than once: rows that already exist in PostgreSQL are skipped,
and the SQLite file is only read, never changed. Start the server once with
the SQLite file first if you still have musiqora_preferences.json or
musiqora_rooms.json, so they are imported into SQLite and get copied too.
"""
import os
import sqlite3
import sys

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

import db  # noqa: E402

# Parents before children, so foreign keys are satisfied.
TABLES = [
    ("users", "id"),
    ("sessions", "token"),
    ("shared_playlists", "share_code"),
    ("user_library", "user_id"),
    ("user_preferences", "user_id"),
    ("room_state", "room_id"),
]


def main() -> int:
    if not db.is_postgres():
        print("Set DATABASE_URL to the PostgreSQL database to copy into.")
        return 1
    default_path = os.path.join(os.environ.get("MUSIQORA_DATA_DIR") or os.path.dirname(db.__file__), "musiqora_auth.db")
    sqlite_path = sys.argv[1] if len(sys.argv) > 1 else default_path
    if not os.path.exists(sqlite_path):
        print(f"SQLite file not found: {sqlite_path}")
        return 1

    src = sqlite3.connect(f"file:{sqlite_path}?mode=ro", uri=True)
    dest = db.connect("")
    db.init_schema(dest)
    pg = dest._conn.cursor()

    for table, key in TABLES:
        src_cols = [r[1] for r in src.execute(f"PRAGMA table_info({table})")]
        if not src_cols:
            print(f"{table}: not in SQLite file, skipped")
            continue
        pg.execute("SELECT column_name FROM information_schema.columns WHERE table_name = %s", (table,))
        dest_cols = {r[0] for r in pg.fetchall()}
        cols = [c for c in src_cols if c in dest_cols]
        rows = src.execute(f"SELECT {', '.join(cols)} FROM {table}").fetchall()
        placeholders = ", ".join(["%s"] * len(cols))
        copied = 0
        for row in rows:
            pg.execute(
                f"INSERT INTO {table} ({', '.join(cols)}) VALUES ({placeholders}) ON CONFLICT ({key}) DO NOTHING",
                tuple(None if v is None else (v if isinstance(v, (int, float)) else str(v)) for v in row),
            )
            copied += pg.rowcount
        print(f"{table}: {copied} of {len(rows)} rows copied")

    # New sign-ups must get IDs after the copied ones.
    pg.execute("SELECT setval(pg_get_serial_sequence('users', 'id'), COALESCE((SELECT MAX(id) FROM users), 0) + 1, false)")
    dest.commit()
    dest.close()
    db.close_pool()
    print("Done.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
