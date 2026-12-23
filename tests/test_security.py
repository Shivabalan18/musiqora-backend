"""Tests for login, sessions, room permissions and outbound URL safety.

Every test uses a throwaway database and rooms file, so the real
musiqora_auth.db and musiqora_rooms.json are never touched.
"""
import os
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, os.path.dirname(os.path.dirname(__file__)))

# Never let tests touch the real data files: importing server runs DB setup
# and one-time migrations in MUSIQORA_DATA_DIR.
if not os.environ.get("MUSIQORA_DATA_DIR"):
    import tempfile as _tempfile
    os.environ["MUSIQORA_DATA_DIR"] = _tempfile.mkdtemp(prefix="musiqora-test-")

import server  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402


class IsolatedServerTestCase(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        tmp = self._tmp.name
        self._patches = [
            patch.object(server, "AUTH_DB_PATH", os.path.join(tmp, "auth.db")),
            patch.object(server, "PREFERENCES_JSON_PATH", os.path.join(tmp, "prefs.json")),
            patch.object(server, "ROOMS_STORE_FILE", os.path.join(tmp, "rooms.json")),
            patch.dict(server.ROOMS, {}, clear=True),
            patch.dict(server.AUTH_RATE_LIMITS, {}, clear=True),
        ]
        for p in self._patches:
            p.start()
        server.init_auth_db()
        if server.db.is_postgres():
            # One shared test database: empty it before each test.
            conn = server.get_db_connection()
            conn.execute("TRUNCATE " + ", ".join(server.db.ALL_TABLES) + " RESTART IDENTITY CASCADE")
            conn.commit()
            conn.close()
        self.client = TestClient(server.app)

    def tearDown(self):
        for p in reversed(self._patches):
            p.stop()
        self._tmp.cleanup()


class AuthTests(IsolatedServerTestCase):
    def register(self, username="alice", password="correct-horse"):
        res = self.client.post("/api/auth/register", json={
            "username": username, "email": f"{username}@example.com", "password": password,
        })
        self.assertEqual(res.status_code, 200, res.text)
        return res.json()["token"]

    def test_register_login_and_me(self):
        token = self.register()
        me = self.client.get("/api/auth/me", headers={"Authorization": f"Bearer {token}"})
        self.assertTrue(me.json()["authenticated"])

        login = self.client.post("/api/auth/login", json={"identifier": "alice", "password": "correct-horse"})
        self.assertEqual(login.status_code, 200)
        self.assertTrue(login.json()["token"])

    def test_short_password_rejected(self):
        res = self.client.post("/api/auth/register", json={
            "username": "bob", "email": "bob@example.com", "password": "1234567",
        })
        self.assertEqual(res.status_code, 400)

    def test_wrong_password_rejected(self):
        self.register()
        res = self.client.post("/api/auth/login", json={"identifier": "alice", "password": "nope-nope"})
        self.assertEqual(res.status_code, 401)

    def test_token_in_url_is_not_accepted(self):
        token = self.register()
        res = self.client.get(f"/api/auth/me?token={token}")
        self.assertFalse(res.json()["authenticated"])

    def test_logout_revokes_session(self):
        token = self.register()
        headers = {"Authorization": f"Bearer {token}"}
        self.client.post("/api/auth/logout", headers=headers)
        self.assertFalse(self.client.get("/api/auth/me", headers=headers).json()["authenticated"])

    def test_delete_account_requires_auth(self):
        self.assertEqual(self.client.post("/api/auth/delete").status_code, 401)

    def test_cors_does_not_allow_credentials(self):
        res = self.client.options("/api/auth/me", headers={
            "Origin": "https://evil.example",
            "Access-Control-Request-Method": "GET",
        })
        self.assertNotEqual(res.headers.get("access-control-allow-credentials"), "true")


class RoomPermissionTests(IsolatedServerTestCase):
    def create_room(self, **extra):
        body = {"name": "Test Room", "host_id": "host1", "host_name": "Host", "room_type": "dj"}
        body.update(extra)
        res = self.client.post("/api/rooms/create", json=body)
        self.assertEqual(res.status_code, 200, res.text)
        data = res.json()
        self.assertTrue(data["member_token"])
        return data["room"]["id"], data["member_token"]

    def join(self, room_id, user_id, token=None, **extra):
        headers = {"X-Room-Token": token} if token else {}
        body = {"user_id": user_id, "user_name": user_id}
        body.update(extra)
        return self.client.post(f"/api/rooms/{room_id}/join", json=body, headers=headers)

    def test_room_data_never_exposes_secrets(self):
        room_id, token = self.create_room(privacy="private", passcode="1234")
        res = self.join(room_id, "guest", passcode="1234")
        payload = res.text
        self.assertNotIn(token, payload)
        self.assertNotIn("1234", payload.replace('"passcode"', ""))
        self.assertNotIn("member_secret_hashes", payload)

    def test_cannot_join_as_host_without_host_token(self):
        room_id, _ = self.create_room()
        res = self.join(room_id, "host1")
        self.assertEqual(res.status_code, 403)

    def test_host_can_rejoin_with_token(self):
        room_id, token = self.create_room(privacy="private", passcode="1234")
        res = self.join(room_id, "host1", token=token)
        self.assertEqual(res.status_code, 200, res.text)

    def test_private_room_requires_passcode(self):
        room_id, _ = self.create_room(privacy="private", passcode="1234")
        self.assertEqual(self.join(room_id, "guest", passcode="0000").status_code, 403)
        self.assertEqual(self.join(room_id, "guest", passcode="1234").status_code, 200)

    def test_private_room_details_hidden_from_non_members(self):
        room_id, token = self.create_room(privacy="private", passcode="1234")
        anon = self.client.get(f"/api/rooms/{room_id}").json()["room"]
        self.assertNotIn("queue", anon)
        self.assertNotIn("chat_messages", anon)
        member = self.client.get(f"/api/rooms/{room_id}?user_id=host1", headers={"X-Room-Token": token}).json()["room"]
        self.assertIn("queue", member)

    def test_private_rooms_not_listed(self):
        self.create_room(privacy="private", passcode="1234")
        res = self.client.get("/api/rooms/list?user_id=host1").json()
        self.assertEqual(res["rooms"], [])

    def test_host_actions_need_token(self):
        room_id, token = self.create_room()
        guest_token = self.join(room_id, "guest").json()["member_token"]
        # The guest knows the host's ID (it's public) but not the host's token.
        forged = self.client.post(f"/api/rooms/{room_id}/control/dj",
                                  json={"caller_id": "host1", "target_id": "guest"},
                                  headers={"X-Room-Token": guest_token})
        self.assertEqual(forged.status_code, 403)
        real = self.client.post(f"/api/rooms/{room_id}/control/dj",
                                json={"caller_id": "host1", "target_id": "guest"},
                                headers={"X-Room-Token": token})
        self.assertEqual(real.status_code, 200, real.text)

    def test_vote_skip_ignores_client_is_host_flag(self):
        room_id, _ = self.create_room()
        self.join(room_id, "g1")
        self.join(room_id, "g2")
        g3 = self.join(room_id, "g3").json()["member_token"]
        res = self.client.post(f"/api/rooms/{room_id}/queue/vote-skip",
                               json={"user_id": "g3", "is_host": True},
                               headers={"X-Room-Token": g3})
        self.assertEqual(res.status_code, 200, res.text)
        self.assertFalse(res.json().get("skipped"))

    def test_queue_add_uses_server_side_name(self):
        room_id, _ = self.create_room(room_type="collaborative")
        token = self.join(room_id, "guest", user_name="Guest").json()["member_token"]
        res = self.client.post(f"/api/rooms/{room_id}/queue/add", headers={"X-Room-Token": token}, json={
            "track": {"id": "t1", "title": "Song"},
            "added_by": {"id": "guest", "name": "<img src=x onerror=alert(1)>"},
        })
        self.assertEqual(res.status_code, 200, res.text)
        # Nothing was playing, so the track starts immediately instead of queueing.
        self.assertEqual(server.ROOMS[room_id].current_track["added_by"]["name"], "Guest")

    def test_chat_requires_membership(self):
        room_id, _ = self.create_room()
        res = self.client.post(f"/api/rooms/{room_id}/chat", json={"user_id": "nobody", "text": "hi"})
        self.assertEqual(res.status_code, 403)

    def test_websocket_rejects_missing_token(self):
        room_id, token = self.create_room()
        with self.client.websocket_connect(f"/ws/room/{room_id}/host1") as ws:
            self.assertEqual(ws.receive_json()["type"], "error")
        with self.client.websocket_connect(f"/ws/room/{room_id}/host1?token={token}") as ws:
            self.assertEqual(ws.receive_json()["type"], "init_state")

    def test_member_tokens_survive_restart(self):
        room_id, token = self.create_room()
        self.assertTrue(server.flush_rooms_to_store())
        server.ROOMS.clear()
        server.load_rooms_from_disk()
        self.assertTrue(server.ROOMS[room_id].verify_member("host1", token))


class AdminAndUrlSafetyTests(IsolatedServerTestCase):
    def test_cache_clear_blocked_for_remote_callers(self):
        res = self.client.post("/api/cache/clear", headers={"X-Forwarded-For": "203.0.113.5"})
        self.assertEqual(res.status_code, 403)

    def test_cache_clear_allowed_with_admin_token(self):
        with patch.dict(os.environ, {"MUSIQORA_ADMIN_TOKEN": "s3cret"}):
            res = self.client.post("/api/cache/clear", headers={
                "X-Forwarded-For": "203.0.113.5", "X-Admin-Token": "s3cret"})
        self.assertEqual(res.status_code, 200)

    def test_url_host_is_checks_real_host(self):
        self.assertTrue(server.url_host_is("https://bit.ly/abc", ["bit.ly"]))
        self.assertTrue(server.url_host_is("https://music.youtube.com/watch?v=x", ["youtube.com"]))
        self.assertFalse(server.url_host_is("http://10.0.0.1/?x=bit.ly", ["bit.ly"]))
        self.assertFalse(server.url_host_is("http://evil.com/music.apple.com", ["music.apple.com"]))
        self.assertFalse(server.url_host_is("http://notyoutube.com/", ["youtube.com"]))
        self.assertFalse(server.url_host_is("file:///etc/passwd", ["bit.ly"]))

    def test_private_addresses_are_not_public(self):
        self.assertFalse(server.is_public_hostname("127.0.0.1"))
        self.assertFalse(server.is_public_hostname("10.1.2.3"))
        self.assertFalse(server.is_public_hostname("169.254.169.254"))
        self.assertFalse(server.is_public_hostname(""))

    def test_safe_urlopen_refuses_internal_targets(self):
        import urllib.error
        import urllib.request
        with self.assertRaises(urllib.error.URLError):
            server.safe_urlopen(urllib.request.Request("http://127.0.0.1:8080/api/ping"), timeout=2)

    def test_import_does_not_fetch_disguised_urls(self):
        with patch("urllib.request.urlopen") as mock_open, \
             patch.object(server.yt_dlp, "YoutubeDL") as mock_ydl:
            result = server.parse_external_playlist("http://10.0.0.5/admin?music.apple.com&youtube.com")
        self.assertIsNone(result)
        mock_open.assert_not_called()
        mock_ydl.assert_not_called()

    def test_playlist_cover_svg_escapes_name(self):
        with patch.dict(server.PLAYLIST_CACHE, {"<script>x</script>": {"songs": []}}, clear=True):
            res = self.client.get("/api/playlist-cover/%3Cscript%3Ex%3C%2Fscript%3E")
        self.assertNotIn("<script>", res.text)



class StorageTests(IsolatedServerTestCase):
    def test_preferences_round_trip(self):
        saved = server.save_user_preferences(42, {"languages": ["tamil", "tamil", " "], "moods": ["chill"], "artists": []})
        self.assertEqual(saved["languages"], ["tamil"])
        loaded = server.load_user_preferences(42)
        self.assertEqual(loaded["languages"], ["tamil"])
        self.assertEqual(loaded["moods"], ["chill"])
        self.assertEqual(server.load_user_preferences(7)["languages"], [])

    def test_shared_playlist_can_be_reshared(self):
        for name in ("First", "Second"):
            res = self.client.post("/api/playlist/share", json={"playlist": {"id": "p1", "share_code": "abc123", "name": name, "songs": [{"id": "s1"}]}})
            self.assertEqual(res.status_code, 200, res.text)
        got = self.client.get("/api/playlist/shared/abc123").json()["playlist"]
        self.assertEqual(got["name"], "Second")
        self.assertEqual(got["songs"], [{"id": "s1"}])

    def test_library_sync_round_trip(self):
        reg = self.client.post("/api/auth/register", json={"username": "carol", "email": "carol@example.com", "password": "long-enough"})
        self.assertEqual(reg.status_code, 200, reg.text)
        headers = {"Authorization": f"Bearer {reg.json()['token']}"}
        sync = self.client.post("/api/auth/sync", headers=headers, json={
            "liked_songs": [{"id": "s1", "title": "Song"}],
            "custom_playlists": [{"id": "p1", "name": "Mine", "songs": []}],
        })
        self.assertEqual(sync.status_code, 200, sync.text)
        lib = self.client.get("/api/auth/library", headers=headers)
        self.assertEqual(lib.status_code, 200, lib.text)
        self.assertIn("s1", lib.text)

    def test_session_expiry_is_enforced(self):
        reg = self.client.post("/api/auth/register", json={"username": "dave", "email": "dave@example.com", "password": "long-enough"})
        token = reg.json()["token"]
        conn = server.get_db_connection()
        conn.execute("UPDATE sessions SET expires_at = ? WHERE token = ?", ("2000-01-01T00:00:00", token))
        conn.commit()
        conn.close()
        me = self.client.get("/api/auth/me", headers={"Authorization": f"Bearer {token}"})
        self.assertFalse(me.json()["authenticated"])

    def test_legacy_json_files_are_imported_once(self):
        import json as _json
        with open(server.PREFERENCES_JSON_PATH, "w", encoding="utf-8") as f:
            _json.dump({"99": {"languages": ["hindi"], "moods": [], "artists": []}}, f)
        with open(server.ROOMS_STORE_FILE, "w", encoding="utf-8") as f:
            _json.dump({"RM-123456": {"id": "RM-123456", "code": "123456", "name": "Old Room", "host_id": "h"}}, f)
        server.import_legacy_preferences_file()
        server.load_rooms_from_disk()
        self.assertEqual(server.load_user_preferences(99)["languages"], ["hindi"])
        self.assertEqual(server.ROOMS["RM-123456"].name, "Old Room")
        self.assertFalse(os.path.exists(server.PREFERENCES_JSON_PATH))
        self.assertTrue(os.path.exists(server.PREFERENCES_JSON_PATH + ".imported"))
        self.assertTrue(os.path.exists(server.ROOMS_STORE_FILE + ".imported"))

    def test_sql_translation(self):
        self.assertEqual(server.db.translate_sql("SELECT a FROM t WHERE x = ? AND y = ?"),
                         "SELECT a FROM t WHERE x = %s AND y = %s")
        self.assertIn("to_char", server.db.translate_sql("UPDATE t SET u = CURRENT_TIMESTAMP"))


if __name__ == "__main__":
    unittest.main()
