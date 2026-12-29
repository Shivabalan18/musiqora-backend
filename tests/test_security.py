"""Tests for login, sessions, room permissions and outbound URL safety.

Every test uses a throwaway database and rooms file, so the real
musiqora_auth.db and musiqora_rooms.json are never touched.
"""
import asyncio
import json
import os
import time
import urllib.parse
import sys
import tempfile
import unittest
from concurrent.futures import ThreadPoolExecutor
from unittest.mock import MagicMock, patch

sys.path.insert(0, os.path.dirname(os.path.dirname(__file__)))

# Never let tests touch the real data files: importing server runs DB setup
# and one-time migrations in MUSIQORA_DATA_DIR.
if not os.environ.get("MUSIQORA_DATA_DIR"):
    import tempfile as _tempfile
    os.environ["MUSIQORA_DATA_DIR"] = _tempfile.mkdtemp(prefix="musiqora-test-")

import httpx  # noqa: E402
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
            patch.dict(server.LOGIN_FAILURES, {}, clear=True),
            patch.dict(server.EMAIL_CODES, {}, clear=True),
            patch.dict(server.EMAILS_SENT, {}, clear=True),
            patch.dict(os.environ, {"BREVO_API_KEY": "", "MUSIQORA_MAIL_FROM": ""}),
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


class ManyUsersTests(IsolatedServerTestCase):
    def sign_up(self, name="alice"):
        res = self.client.post("/api/auth/register", json={
            "username": name, "email": f"{name}@example.com", "password": "correct-horse"})
        return {"Authorization": f"Bearer {res.json()['token']}"}

    def test_slow_database_does_not_freeze_the_server(self):
        real = server.get_db_connection

        def slow():
            time.sleep(0.4)
            return real()

        async def scenario():
            transport = httpx.ASGITransport(app=server.app)
            async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
                body = {"identifier": "nobody", "password": "whatever1"}
                logins = [asyncio.create_task(client.post("/api/auth/login", json=body)) for _ in range(5)]
                await asyncio.sleep(0.1)
                started = time.monotonic()
                await client.get("/api/ping")
                waited = time.monotonic() - started
                await asyncio.gather(*logins)
                return waited

        with patch.object(server, "get_db_connection", slow):
            self.assertLess(asyncio.run(scenario()), 0.3)

    def test_devices_syncing_together_keep_every_song(self):
        headers = self.sign_up()
        with ThreadPoolExecutor(8) as pool:
            codes = list(pool.map(lambda n: self.client.post(
                "/api/auth/sync", headers=headers, json={"liked_songs": [f"song{n}"]}).status_code, range(16)))
        self.assertEqual(set(codes), {200})
        liked = self.client.get("/api/auth/library", headers=headers).json()["liked_songs"]
        self.assertEqual(set(liked), {f"song{n}" for n in range(16)})

    def test_guesses_sent_at_once_are_limited(self):
        self.sign_up()
        guess = {"identifier": "alice", "password": "wrong-password"}
        with patch.object(server, "check_auth_rate_limit"), ThreadPoolExecutor(20) as pool:
            codes = list(pool.map(lambda _: self.client.post("/api/auth/login", json=guess).status_code, range(30)))
        self.assertEqual(codes.count(401), server.MAX_LOGIN_FAILURES)

    def test_right_password_does_not_use_up_attempts(self):
        self.sign_up()
        with patch.object(server, "check_auth_rate_limit"):
            for path, who in (("login", "identifier"), ("gmail", "email")):
                for _ in range(server.MAX_LOGIN_FAILURES + 2):
                    res = self.client.post(f"/api/auth/{path}", json={who: "alice@example.com", "password": "correct-horse"})
                    self.assertEqual(res.status_code, 200)

    def test_same_request_from_many_people_is_fetched_once(self):
        calls = []

        def fetch():
            calls.append(1)
            time.sleep(0.2)
            return {"songs": [1]}

        key = f"test-{time.time()}"
        with ThreadPoolExecutor(10) as pool:
            answers = list(pool.map(lambda _: server._cached_call(key, 60, fetch, bool), range(10)))
        self.assertEqual(len(calls), 1)
        self.assertTrue(all(a == {"songs": [1]} for a in answers))
        self.assertEqual(server._IN_FLIGHT, {})

    def test_visitors_behind_the_host_proxy_are_told_apart(self):
        def attempt(ip):
            return self.client.post("/api/auth/login", json={}, headers={"CF-Connecting-IP": ip}).status_code

        with patch.dict(os.environ, {"RENDER": "true"}):
            self.assertIn(429, [attempt("1.1.1.1") for _ in range(25)])
            self.assertEqual(attempt("2.2.2.2"), 400)
        with patch.dict(os.environ, {"RENDER": ""}):  # elsewhere the header can be faked
            self.assertIn(429, [attempt(f"3.3.3.{n}") for n in range(25)])

    def test_oversized_requests_are_refused(self):
        big = b"x" * 2000

        def chunks():
            for _ in range(3):
                yield big

        with patch.object(server, "MAX_BODY_BYTES", 1000):
            self.assertEqual(self.client.post("/api/auth/login", content=big).status_code, 413)
            self.assertEqual(self.client.post("/api/auth/login", content=chunks()).status_code, 413)

    def test_security_and_caching_headers(self):
        page = self.client.get("/")
        self.assertEqual(page.headers["x-content-type-options"], "nosniff")
        self.assertEqual(page.headers["cache-control"], "no-cache")
        self.assertIn("max-age=604800", self.client.get("/app.js?v=1").headers["cache-control"])
        self.assertEqual(self.client.get("/sw.js").headers["cache-control"], "no-cache")


class EmailCodeTests(IsolatedServerTestCase):
    def setUp(self):
        super().setUp()
        self.sent = []
        extra = [
            patch.dict(os.environ, {"BREVO_API_KEY": "test", "MUSIQORA_MAIL_FROM": "app@example.com"}),
            patch.object(server, "send_email", lambda to, subject, text: self.sent.append((to, text)) or True),
        ]
        for p in extra:
            p.start()
        self._patches += extra

    def sign_up(self, path="register", **more):
        return self.client.post(f"/api/auth/{path}", json={
            "username": "alice", "email": "alice@example.com", "password": "correct-horse", **more})

    def code(self):
        return server.EMAIL_CODES["alice@example.com"]["code"]

    def test_account_needs_the_emailed_code(self):
        for path in ("register", "gmail"):
            with self.subTest(path):
                self.assertTrue(self.sign_up(path).json()["needs_code"])
        self.assertEqual(len(self.sent), 1)  # the second request came within a minute
        self.assertIn(self.code(), self.sent[0][1])
        self.assertTrue(self.sign_up(email_code="x").json()["needs_code"])
        self.assertTrue(self.sign_up(email_code=self.code()).json()["success"])
        self.assertNotIn("alice@example.com", server.EMAIL_CODES)

    def test_code_cannot_be_guessed_or_used_for_another_address(self):
        self.sign_up()
        right = self.code()
        self.assertTrue(self.sign_up(email="bob@example.com", email_code=right).json()["needs_code"])
        for _ in range(server.EMAIL_CODE_TRIES):
            self.sign_up(email_code="wrong!")
        self.assertFalse(self.sign_up(email_code=right).json()["success"])

    def test_expired_code_is_refused(self):
        self.sign_up()
        server.EMAIL_CODES["alice@example.com"]["expires"] = 0
        self.assertFalse(self.sign_up(email_code="000000").json()["success"])

    def test_silent_renewal_sends_no_email(self):
        self.assertEqual(self.sign_up("gmail", renew_only=True).status_code, 401)
        self.assertEqual(self.sent, [])

    def test_mail_failure_is_reported(self):
        with patch.object(server, "send_email", lambda *a: False):
            self.assertEqual(self.sign_up().status_code, 502)
        self.assertTrue(self.sign_up().json()["needs_code"])

    def test_reset_code_by_email(self):
        self.sign_up()
        self.sign_up(email_code=self.code())
        server.EMAILS_SENT.clear()
        self.sent.clear()
        known = self.client.post("/api/auth/reset-code", json={"identifier": "alice"})
        unknown = self.client.post("/api/auth/reset-code", json={"identifier": "nobody"})
        self.assertEqual(known.json(), unknown.json())
        self.assertEqual(len(self.sent), 1)
        code = self.sent[0][1].split("code is ")[1].split()[0]
        res = self.client.post("/api/auth/reset-password", json={
            "identifier": "alice", "code": code, "new_password": "brand-new-pass"})
        self.assertTrue(res.json()["success"], res.text)

    def test_reset_code_without_email_service(self):
        with patch.dict(os.environ, {"BREVO_API_KEY": ""}):
            res = self.client.post("/api/auth/reset-code", json={"identifier": "alice"})
        self.assertEqual(res.status_code, 503)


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

    def test_google_token_from_another_site_is_refused(self):
        self.register()
        def answer(aud):
            body = json.dumps({"aud": aud, "email": "alice@example.com", "email_verified": "true"}).encode()
            res = MagicMock(status=200)
            res.read.return_value = body
            res.__enter__.return_value = res
            return res
        payload = {"email": "alice@example.com", "id_token": "x" * 40}
        for ids, aud, expected in (("", "evil", 401), ("mine", "evil", 401), ("mine", "mine", 200)):
            with patch.dict(os.environ, {"MUSIQORA_GOOGLE_CLIENT_IDS": ids}), \
                    patch.object(server.urllib.request, "urlopen", return_value=answer(aud)):
                self.assertEqual(self.client.post("/api/auth/gmail", json=payload).status_code, expected, (ids, aud))

    def test_guessing_one_account_is_stopped(self):
        self.register()
        for i in range(server.MAX_LOGIN_FAILURES):
            server.AUTH_RATE_LIMITS.clear()  # as if every attempt came from a new address
            who = "alice" if i % 2 else "alice@example.com"
            self.assertEqual(self.client.post("/api/auth/login", json={"identifier": who, "password": "wrong-one"}).status_code, 401)
        server.AUTH_RATE_LIMITS.clear()
        right = {"identifier": "alice", "password": "correct-horse"}
        self.assertEqual(self.client.post("/api/auth/login", json=right).status_code, 429)
        res = self.client.post("/api/auth/gmail", json={"email": "alice@example.com", "password": "correct-horse"})
        self.assertEqual(res.status_code, 429)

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


class TwoPhonesTests(IsolatedServerTestCase):
    """One account on two phones."""

    def setUp(self):
        super().setUp()
        res = self.client.post("/api/auth/register", json={
            "username": "alice", "email": "alice@example.com", "password": "correct-horse"})
        self.headers = {"Authorization": f"Bearer {res.json()['token']}"}

    def sync(self, **data):
        res = self.client.post("/api/auth/sync", json=data, headers=self.headers)
        self.assertEqual(res.status_code, 200, res.text)
        return res.json()["merged_library"]

    def mutate(self, action, **data):
        res = self.client.post("/api/auth/sync/mutation", json={"action": action, **data}, headers=self.headers)
        self.assertEqual(res.status_code, 200, res.text)

    def test_unliked_song_stays_unliked(self):
        self.sync(liked_songs=["s1", "s2"])
        self.mutate("UNLIKE_SONG", track_id="s1")
        self.assertEqual(self.sync(liked_songs=["s1", "s2"])["liked_songs"], ["s2"])  # the other phone
        library = self.client.get("/api/auth/library", headers=self.headers).json()
        self.assertEqual((library["liked_songs"], library["unliked_songs"]), (["s2"], ["s1"]))
        again = self.sync(liked_songs=["s1", "s2"], newly_liked=["s1"])
        self.assertEqual((sorted(again["liked_songs"]), again["unliked_songs"]), (["s1", "s2"], []))
        self.mutate("UNLIKE_SONG", track_id="s1")
        self.mutate("LIKE_SONG", track={"id": "s1", "title": "One"})
        self.assertIn("s1", self.sync(liked_songs=["s2"])["liked_songs"])

    def test_liked_song_details_reach_a_new_phone(self):
        self.mutate("LIKE_SONG", track={"id": "s1", "title": "One", "artist": "A", "stream_url": "blob:x", "lyrics_data": {}})
        self.sync(liked_songs=["s1", "s2"], liked_tracks=[{"id": "s2", "title": "Two"}, {"id": "gone", "title": "X"}, "bad"])
        tracks = self.client.get("/api/auth/library", headers=self.headers).json()["liked_tracks"]
        self.assertEqual(tracks, {"s1": {"id": "s1", "title": "One", "artist": "A"}, "s2": {"id": "s2", "title": "Two"}})

    def test_playlist_edited_on_both_phones_keeps_both_edits(self):
        song = lambda i: {"id": i, "title": i}
        playlist = lambda t, *ids: {"id": "p", "name": "P", "createdAt": 1, "updatedAt": t, "songs": [song(i) for i in ids]}
        ids = lambda library: [s["id"] for s in library["custom_playlists"][0]["songs"]]
        self.sync(custom_playlists=[playlist(1, "1", "2", "3")])
        self.sync(custom_playlists=[playlist(5, "1", "3", "A")])  # phone A removed 2 and added A
        merged = self.sync(custom_playlists=[playlist(9, "2", "3", "B")],  # phone B, offline, removed 1 and added B
                           playlist_bases={"p": ["1", "2", "3"]})
        self.assertEqual(ids(merged), ["3", "B", "A"])
        older = self.sync(custom_playlists=[playlist(2, "1", "2", "3", "C")], playlist_bases={"p": ["1", "2", "3"]})
        self.assertEqual(sorted(ids(older)), ["3", "A", "B", "C"])

    def test_opened_artist_pages_do_not_break_sync(self):
        merged = self.sync(liked_songs=["s1"], recent_searches=[{"type": "artist", "title": "Anirudh"}, {"query": None}, "x"])
        self.assertEqual((merged["liked_songs"], len(merged["recent_searches"])), (["s1"], 2))

    def test_someone_elses_email_cannot_be_a_username(self):
        body = {"username": "bob@example.com", "email": "mallory@example.com", "password": "correct-horse"}
        self.assertEqual(self.client.post("/api/auth/register", json=body).status_code, 400)
        conn = server.get_db_connection()  # an account like that made before the rule existed
        conn.execute("INSERT INTO users (id, username, email, password_hash, salt) VALUES (0, 'alice@example.com', 'm@x.com', 'x', 'y')")
        conn.commit()
        conn.close()
        res = self.client.post("/api/auth/login", json={"identifier": "alice@example.com", "password": "correct-horse"})
        self.assertEqual(res.status_code, 200, res.text)
        self.assertEqual(server.make_password_reset_code("alice@example.com")["email"], "alice@example.com")

    def test_changing_the_password_signs_out_other_devices(self):
        login = {"identifier": "alice", "password": "correct-horse"}
        other = {"Authorization": "Bearer " + self.client.post("/api/auth/login", json=login).json()["token"]}
        res = self.client.post("/api/auth/password", headers=self.headers,
                               json={"current_password": "correct-horse", "new_password": "brand-new-horse"})
        self.assertEqual(res.status_code, 200, res.text)
        self.assertEqual(self.client.get("/api/auth/library", headers=other).status_code, 401)
        self.assertEqual(self.client.get("/api/auth/library", headers=self.headers).status_code, 200)

    def test_password_reset_ends_the_wrong_password_lock(self):
        for _ in range(server.MAX_LOGIN_FAILURES):
            server.start_login_attempt("alice@example.com")
        code = server.make_password_reset_code("alice")["code"]
        body = {"identifier": "alice", "code": code, "new_password": "brand-new-horse"}
        self.assertEqual(self.client.post("/api/auth/reset-password", json=body).status_code, 200)
        res = self.client.post("/api/auth/login", json={"identifier": "alice", "password": "brand-new-horse"})
        self.assertEqual(res.status_code, 200, res.text)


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

    def test_chat_reaches_the_room_from_old_and_new_apps(self):
        room_id, token = self.create_room()
        with self.client.websocket_connect(f"/ws/room/{room_id}/host1?token={token}") as ws:
            self.assertEqual(ws.receive_json()["type"], "init_state")
            for sent in ({"type": "chat", "message_type": "message", "text": "new"}, {"type": "message", "text": "old"}):
                ws.send_json(sent)
                got = ws.receive_json()
                self.assertEqual((got["type"], got["message"]["text"]), ("chat_message", sent["text"]))

    def test_reconnecting_does_not_remove_the_member(self):
        room_id, _ = self.create_room()
        token = self.join(room_id, "guest").json()["member_token"]
        url = f"/ws/room/{room_id}/guest?token={token}"
        with self.client.websocket_connect(url) as old:
            old.receive_json()
            with self.client.websocket_connect(url) as new:
                new.receive_json()
                old.close()
                new.send_json({"type": "ping"})
                self.assertEqual(new.receive_json()["type"], "pong")
                self.assertIn("guest", server.ROOMS[room_id].participants)
                self.assertIn("guest", server.ROOMS[room_id].connections)

    def test_lost_connection_keeps_the_member_then_hands_over_the_host(self):
        with patch.object(server, "ROOM_AWAY_SECONDS", 0.2):
            room_id, host_token = self.create_room()
            guest_token = self.join(room_id, "guest").json()["member_token"]
            room = server.ROOMS[room_id]
            guest_url = f"/ws/room/{room_id}/guest?token={guest_token}"
            host_url = f"/ws/room/{room_id}/host1?token={host_token}"
            with self.client:  # one event loop for every connection
                with self.client.websocket_connect(guest_url) as guest:
                    guest.receive_json()
                    with self.client.websocket_connect(host_url) as host:
                        host.receive_json()
                    self.assertIn("host1", room.participants)  # a short drop removes nobody
                    msg = guest.receive_json()
                    self.assertEqual((msg["type"], msg["room"]["host_id"]), ("member_left", "guest"))
                    self.assertTrue(room.can_control("guest"))
                    self.assertFalse(room.can_control("host1"))
                    with self.client.websocket_connect(host_url) as host:
                        self.assertEqual(host.receive_json()["room"]["host_id"], "host1")
                        back = guest.receive_json()
                        self.assertEqual((back["type"], back["participant"]["name"]), ("member_joined", "Host"))
                        self.assertEqual(room.participants["guest"]["role"], "member")

    def test_leaving_dj_gives_control_back(self):
        room_id, token = self.create_room()
        guest = self.join(room_id, "guest").json()["member_token"]
        self.client.post(f"/api/rooms/{room_id}/control/dj", headers={"X-Room-Token": token},
                         json={"caller_id": "host1", "target_id": "guest"})
        self.assertEqual(server.ROOMS[room_id].current_dj_id, "guest")
        self.client.post(f"/api/rooms/{room_id}/leave", headers={"X-Room-Token": guest}, json={"user_id": "guest"})
        self.assertEqual(server.ROOMS[room_id].current_dj_id, "host1")
        self.join(room_id, "guest")
        self.assertFalse(server.ROOMS[room_id].can_control("guest"))

    def test_one_song_ending_moves_on_only_once(self):
        room_id, token = self.create_room(current_track={"id": "1", "title": "One"})
        room = server.ROOMS[room_id]
        room.queue = [{"id": "2", "title": "Two"}, {"id": "3", "title": "Three"}]
        for _ in range(2):  # the host's and the DJ's phone both say song 1 ended
            self.client.post(f"/api/rooms/{room_id}/queue/vote-skip", headers={"X-Room-Token": token},
                             json={"user_id": "host1", "track_id": "1"})
        self.assertEqual(room.current_track["id"], "2")

    def test_late_joiner_gets_the_current_position(self):
        room_id, _ = self.create_room(current_track={"id": "1", "title": "One"}, is_playing=True, position_ms=5000)
        server.ROOMS[room_id].server_timestamp -= 60
        position = self.join(room_id, "guest").json()["room"]["position_ms"]
        self.assertTrue(65000 <= position < 67000, position)
        server.ROOMS[room_id].is_playing = False
        self.assertEqual(self.join(room_id, "guest2").json()["room"]["position_ms"], 5000)

    def test_abandoned_rooms_are_not_listed_as_live(self):
        room_id, _ = self.create_room()
        listed = lambda: [r["id"] for r in self.client.get("/api/rooms/list").json()["rooms"]]
        self.assertIn(room_id, listed())
        server.ROOMS[room_id].created_at = server.ROOMS[room_id].updated_at = time.time() - 600
        self.assertNotIn(room_id, listed())

    def test_song_battle_winner_plays_next(self):
        room_id, token = self.create_room()
        guest = self.join(room_id, "guest").json()["member_token"]
        headers = {"X-Room-Token": token}
        a, b = {"id": "a", "title": "A"}, {"id": "b", "title": "B"}
        url = f"/api/rooms/{room_id}/battle"
        start = {"caller_id": "host1", "track_a": a, "track_b": b}
        self.assertEqual(self.client.post(f"{url}/start", headers=headers, json={**start, "track_b": a}).status_code, 400)
        self.assertEqual(self.client.post(f"{url}/start", headers={"X-Room-Token": guest}, json={**start, "caller_id": "guest"}).status_code, 403)
        battle = self.client.post(f"{url}/start", headers=headers, json=start).json()["battle"]
        self.assertEqual(self.client.post(f"{url}/start", headers=headers, json=start).status_code, 409)
        self.assertEqual(self.client.post(f"{url}/vote", headers=headers, json={"user_id": "host1", "choice": "x"}).status_code, 400)
        self.client.post(f"{url}/vote", headers=headers, json={"user_id": "host1", "choice": "a"})
        self.client.post(f"{url}/vote", headers=headers, json={"user_id": "host1", "choice": "b"})
        room = server.ROOMS[room_id]
        room.current_track = {"id": "now"}
        room.queue = [{"id": "a"}, {"id": "b"}]
        asyncio.run(server.finish_song_battle(room, battle["id"]))
        self.assertEqual([t["id"] for t in room.queue], ["b", "a"])
        self.assertIsNone(room.active_battle)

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

    def test_invite_shows_the_song_only_when_the_link_is_enough_to_join(self):
        for passcode, title in (("", "Hello"), ("1234", None)):
            room_id, _ = self.create_room(privacy="private", passcode=passcode, current_track={"title": "Hello"})
            track = self.client.get(f"/api/rooms/{room_id}").json()["room"]["current_track"]
            self.assertEqual((track or {}).get("title"), title)

    def test_invite_links(self):
        res = self.client.get("/r/RM-123456", follow_redirects=False)
        self.assertEqual(res.headers["location"], "/?room=RM-123456")
        res = self.client.get("/r/a%26x=1", follow_redirects=False)
        self.assertEqual(res.headers["location"], "/?room=a%26x%3D1")
        links = self.client.get("/.well-known/assetlinks.json")
        self.assertEqual(links.status_code, 200)
        self.assertEqual(links.json()[0]["target"]["package_name"], "com.musiqora.music")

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

    def test_old_login_page_goes_to_the_app(self):
        """The old page pretended to sign people in with Google."""
        for path in ("/login", "/login.html"):
            res = self.client.get(path, follow_redirects=False)
            self.assertEqual(res.status_code, 307, path)
            self.assertEqual(res.headers["location"], "/?login=true")

    def test_playlist_cover_svg_escapes_name(self):
        with patch.dict(server.PLAYLIST_CACHE, {"<script>x</script>": {"songs": []}}, clear=True):
            res = self.client.get("/api/playlist-cover/%3Cscript%3Ex%3C%2Fscript%3E")
        self.assertNotIn("<script>", res.text)



class LocalSongFileTests(IsolatedServerTestCase):
    """The stream address serves songs only, never the files that live beside the playlist folders."""

    def setUp(self):
        super().setUp()
        base = os.path.join(self._tmp.name, "music")
        os.makedirs(os.path.join(base, "Road trip"))
        for name, data in (("musiqora_auth.db", b"private"), (".env", b"private"), ("loose.mp3", b"loose"),
                           (os.path.join("Road trip", "Song 100%.mp3"), b"0123456789"),
                           (os.path.join("Road trip", "notes.txt"), b"private")):
            with open(os.path.join(base, name), "wb") as f:
                f.write(data)
        with open(os.path.join(self._tmp.name, "outside.mp3"), "wb") as f:
            f.write(b"private")
        patcher = patch.object(server, "BASE_DIR", base)
        patcher.start()
        self.addCleanup(patcher.stop)

    def test_private_files_are_never_served(self):
        for path in ("%252e/musiqora_auth.db", "%252e/.env", "%252e/%252eenv", "%252e/loose.mp3", "%252e%252e/outside.mp3",
                     "Road%20trip/notes.txt", "Road%20trip/%252e%252e%252fmusiqora_auth.db", "%20%252e%20/musiqora_auth.db",
                     "Road%20trip/%252e%252e%252f%252e%252e%252foutside.mp3", "Road%20trip/%2500.mp3"):
            for headers in ({}, {"Range": "bytes=0-0"}):
                res = self.client.get("/api/stream/" + path, headers=headers)
                self.assertEqual(res.status_code, 404, path)
                self.assertNotIn(b"private", res.content)

    def test_songs_still_play_and_seek(self):
        url = "/api/stream/Road%20trip/Song%20100%25.mp3"
        self.assertEqual(self.client.get(url).content, b"0123456789")
        part = self.client.get(url, headers={"Range": "bytes=2-4"})
        self.assertEqual((part.status_code, part.content), (206, b"234"))
        self.assertEqual(self.client.get(url, headers={"Range": "bytes=50-"}).status_code, 416)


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

    def test_share_code_is_found_in_any_case(self):
        code = self.client.post("/api/playlist/share", json={"playlist": {"id": "p1", "name": "Mix", "songs": []}}).json()["share_code"]
        self.assertEqual(code, code.upper())
        self.assertEqual(self.client.get(f"/api/playlist/shared/{code.lower()}").status_code, 200)
        self.client.post("/api/playlist/share", json={"playlist": {"id": "p2", "share_code": "aB-c_9xZ", "name": "Old", "songs": []}})
        got = self.client.get("/api/playlist/shared/AB-C_9XZ")
        self.assertEqual(got.json()["playlist"]["share_code"], "aB-c_9xZ")

    def test_only_the_owner_can_change_a_shared_playlist(self):
        def share(user, name, **extra):
            with patch.object(server, "get_current_user_from_request", return_value=user):
                return self.client.post("/api/playlist/share", json={"playlist": {"id": "p", "share_code": "OWNED234", "name": name, "songs": []}, **extra})
        owner = {"id": 1, "display_name": "Owner"}
        friend = {"id": 2, "display_name": "Friend"}
        self.assertEqual(share(owner, "Mine").json()["share_code"], "OWNED234")
        self.assertEqual(share(friend, "Taken", update_only=True).status_code, 403)
        self.assertEqual(share(None, "Taken", update_only=True).status_code, 403)
        self.assertNotEqual(share(friend, "Copy").json()["share_code"], "OWNED234")
        self.assertEqual(self.client.get("/api/playlist/shared/OWNED234").json()["playlist"]["name"], "Mine")
        self.assertEqual(share(owner, "Renamed", update_only=True).status_code, 200)
        self.assertEqual(self.client.get("/api/playlist/shared/OWNED234").json()["playlist"]["name"], "Renamed")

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



class RecommendationTests(IsolatedServerTestCase):
    """Recommendation mixes, with JioSaavn search replaced by a fake catalog."""

    def song(self, sid, title, artist, lang, year="2026"):
        return {"id": f"saavn_{sid}", "title": title, "artist": artist, "language": lang,
                "year": year, "stream_url": f"https://x/{sid}.mp4"}

    def fake_search(self, catalog):
        def search(q="", n=25, type="songs"):
            ql = q.lower()
            return [dict(x) for x in catalog if any(w in ql for w in (x["language"], x["artist"].lower().split(",")[0]))][:n]
        return search

    def setUp(self):
        super().setUp()
        server.RECO_LRU_CACHE.clear()
        server.SEARCH_LRU_CACHE.clear()

    def test_new_hindi_user_gets_hindi_discover_weekly(self):
        catalog = [self.song(f"ta{i}", f"Tamil Song {i}", "Anirudh Ravichander", "tamil") for i in range(20)]
        catalog += [self.song(f"hi{i}", f"Hindi Song {i}", f"Hindi Artist {i % 7}", "hindi") for i in range(20)]
        with patch.object(server, "online_search", side_effect=self.fake_search(catalog)):
            res = self.client.post("/api/online/discover-weekly", json={"favorite_artists": [], "preferred_languages": ["Hindi"]})
        tracks = res.json()["tracks"]
        self.assertTrue(tracks)
        self.assertTrue(all(t["language"] == "hindi" for t in tracks), [t["language"] for t in tracks])

    def test_discover_weekly_excludes_played_and_limits_artists(self):
        catalog = [self.song(f"hi{i}", f"Song {i}", "Same Artist", "hindi") for i in range(10)]
        catalog += [self.song(f"o{i}", f"Other {i}", f"Artist {i}", "hindi") for i in range(10)]
        with patch.object(server, "online_search", side_effect=self.fake_search(catalog)):
            res = self.client.post("/api/online/discover-weekly", json={
                "favorite_artists": ["Same Artist"], "preferred_languages": ["Hindi"], "played_song_ids": ["saavn_o1"]})
        tracks = res.json()["tracks"]
        self.assertNotIn("saavn_o1", [t["id"] for t in tracks])
        self.assertLessEqual(sum(t["artist"] == "Same Artist" for t in tracks), 2)

    def test_discover_weekly_is_stable_within_a_week(self):
        catalog = [self.song(f"hi{i}", f"Song {i}", f"Artist {i}", "hindi") for i in range(30)]
        body = {"favorite_artists": ["Artist 1"], "preferred_languages": ["Hindi"]}
        with patch.object(server, "online_search", side_effect=self.fake_search(catalog)):
            first = [t["id"] for t in self.client.post("/api/online/discover-weekly", json=body).json()["tracks"]]
            server.RECO_LRU_CACHE.clear()
            second = [t["id"] for t in self.client.post("/api/online/discover-weekly", json=body).json()["tracks"]]
        self.assertEqual(first, second)

    def test_release_radar_dedupes_versions_and_skips_year_titles(self):
        year = str(server.datetime.now().year)
        catalog = [
            self.song("a", "Tu Mil Jaaye", "Sachin-Jigar, Arijit Singh", "hindi"),
            self.song("b", "Tu Mil Jaaye (Arabic Version)", "Sachin-Jigar, Jamila", "hindi"),
            self.song("c", "Tu Mil Jaaye", "Arijit Singh, Sachin-Jigar", "hindi"),
            self.song("d", year, "Sachin-Jigar", "hindi"),
            self.song("e", "Different Song", "Sachin-Jigar", "hindi"),
        ]
        with patch.object(server, "online_search", side_effect=self.fake_search(catalog)):
            res = self.client.post("/api/online/release-radar", json={"favorite_artists": ["Sachin-Jigar"], "preferred_languages": ["Hindi"]})
        titles = [t["title"] for t in res.json()["tracks"]]
        self.assertEqual(sorted(titles), ["Different Song", "Tu Mil Jaaye"])

    def test_release_radar_queries_use_current_year(self):
        seen = []
        def search(q="", n=25, type="songs"):
            seen.append(q)
            return []
        with patch.object(server, "online_search", side_effect=search):
            self.client.post("/api/online/release-radar", json={"preferred_languages": ["Tamil"]})
        self.assertTrue(any(str(server.datetime.now().year) in q for q in seen))

    def test_prefer_languages_only_drops_when_enough_match(self):
        songs = [{"language": "tamil"}] * 3 + [{"language": "telugu"}] * 5
        self.assertEqual(len(server.prefer_languages(songs, ["tamil"], min_keep=3)), 3)
        mixed = server.prefer_languages(songs, ["tamil"], min_keep=5)
        self.assertEqual(len(mixed), 8)
        self.assertEqual(mixed[0]["language"], "tamil")

    def test_search_cache_is_not_modified_by_recommendations(self):
        payload = {"results": [{"id": "x1", "title": "Song", "more_info": {}}]}
        with patch.object(server, "fetch_json_safe", return_value=payload), \
             patch.object(server, "format_saavn_song", side_effect=lambda i: {"id": "saavn_" + i["id"], "title": i["title"], "stream_url": "u"}):
            first = server.online_search("cache probe")
            first[0]["recommendation_reason"] = "New release by Someone"
            again = server.online_search("cache probe")
        self.assertNotIn("recommendation_reason", again[0])

    def test_discover_weekly_drops_artists_the_listener_keeps_skipping(self):
        catalog = [self.song(f"sk{i}", f"Skipped {i}", "Skipped Artist", "hindi") for i in range(10)]
        catalog += [self.song(f"o{i}", f"Other {i}", f"Artist {i}", "hindi") for i in range(25)]
        with patch.object(server, "online_search", side_effect=self.fake_search(catalog)):
            res = self.client.post("/api/online/discover-weekly", json={
                "favorite_artists": ["Skipped Artist"], "preferred_languages": ["Hindi"],
                "artist_affinities": {"Skipped Artist": -6, "Artist 3": 2}})
        artists = [t["artist"] for t in res.json()["tracks"]]
        self.assertTrue(artists)
        self.assertNotIn("Skipped Artist", artists)

    def test_smart_recommendations_follow_listening_behaviour(self):
        catalog = [self.song(f"lv{i}", f"Loved {i}", "Loved Artist", "hindi") for i in range(5)]
        catalog += [self.song(f"sk{i}", f"Skipped {i}", "Skipped Artist", "hindi") for i in range(5)]
        catalog += [self.song(f"o{i}", f"Other {i}", f"Artist {i}", "hindi") for i in range(20)]
        body = {"favorite_artists": ["Skipped Artist"], "preferred_languages": ["Hindi"], "limit": 10,
                "artist_affinities": {"Loved Artist": 12, "Skipped Artist": -6}}
        with patch.object(server, "online_search", side_effect=self.fake_search(catalog)):
            recos = self.client.post("/api/online/smart-recommendations", json=body).json()["recommendations"]
        artists = [r["artist"] for r in recos]
        self.assertEqual(artists[0], "Loved Artist")   # played a lot, never followed
        # Followed but always skipped: only used after every other song.
        skipped_at = [i for i, a in enumerate(artists) if a == "Skipped Artist"]
        others_at = [i for i, a in enumerate(artists) if a != "Skipped Artist"]
        self.assertTrue(not skipped_at or min(skipped_at) > max(others_at), artists)

    def test_affinity_input_is_sanitised(self):
        parsed = server.parse_artist_affinities({"Anirudh": "5", "": 3, "Bad": "x", "Huge": 1e9, "Nan": float("nan"), "X": 4})
        self.assertEqual(parsed, {"anirudh": 5.0, "huge": 30.0})
        self.assertEqual(server.parse_artist_affinities(["not", "a", "dict"]), {})

    def test_defaults_follow_language(self):
        self.assertIn("Arijit Singh", server.default_artists_for("Hindi"))
        self.assertNotIn("Anirudh Ravichander", server.default_artists_for("hindi"))
        self.assertEqual(server.default_artists_for("klingon"), [])


class SearchTests(IsolatedServerTestCase):
    """/api/online/search/all with JioSaavn replaced by a fake catalog."""

    CATALOG = [
        # Hindi original plus a near-unplayed Tamil upload with the same name.
        {"id": "k1", "title": "Kesariya", "artist": "Pritam, Arijit Singh", "language": "hindi", "year": "2022", "play_count": 90000000},
        {"id": "k2", "title": "Kesariya (Lofi Flip)", "artist": "VIBIE", "language": "hindi", "year": "2022", "play_count": 500000},
        {"id": "s1", "title": "SHAPE OF YOU", "artist": "Fabi 461", "language": "tamil", "year": "2026", "play_count": 5},
        {"id": "s2", "title": "Shape of You", "artist": "Ed Sheeran", "language": "english", "year": "2024", "play_count": 164000000},
        {"id": "s3", "title": "Shape of You", "artist": "Ed Sheeran", "language": "english", "year": "2017", "play_count": 164000000},
        {"id": "h1", "title": "Hukum (From \"Jailer\")", "artist": "Anirudh Ravichander", "language": "tamil", "year": "2023", "play_count": 30000000},
        {"id": "h2", "title": "Hukum", "artist": "Dinker Kalvala", "language": "telugu", "year": "2023", "play_count": 200000},
        {"id": "h3", "title": "Hukum Theme", "artist": "Anirudh Ravichander", "language": "tamil", "year": "2023", "play_count": 900000},
        {"id": "h4", "title": "Hukum Mix", "artist": "Anirudh Ravichander", "language": "tamil", "year": "2023", "play_count": 900000},
    ]

    def fake_fetch(self, url, timeout=7, retries=2):
        params = urllib.parse.parse_qs(urllib.parse.urlparse(url).query)
        if params.get("__call") != ["search.getResults"]:
            return None  # autocomplete / albums / album details unavailable
        words = params["q"][0].lower().rstrip("*").split()
        langs = {"tamil", "hindi", "english", "telugu"}
        lang = next((w for w in words if w in langs), None)
        name = " ".join(w for w in words if w not in langs)
        hits = [dict(x) for x in self.CATALOG if name in x["title"].lower()
                and (lang is None or x["language"] == lang)]
        return {"results": hits}

    def fmt(self, item):
        return {"id": "saavn_" + item["id"], "raw_id": item["id"], "title": item["title"],
                "artist": item["artist"], "language": item["language"], "year": item["year"],
                "play_count": item["play_count"], "album": "", "album_id": "",
                "cover_url": "", "stream_url": "u"}

    def search(self, **params):
        server.SEARCH_LRU_CACHE.clear()
        with patch.object(server, "fetch_json_safe", side_effect=self.fake_fetch), \
             patch.object(server, "format_saavn_song", side_effect=self.fmt), \
             patch.object(server, "search_youtube_music", return_value=[]):
            res = self.client.get("/api/online/search/all", params=params)
        self.assertEqual(res.status_code, 200, res.text)
        return res.json()

    def test_all_chip_shows_other_languages(self):
        data = self.search(q="Kesariya", lang="all", pref_lang="tamil")
        self.assertEqual(data["songs"][0]["id"], "saavn_k1")
        self.assertIsNone(data["did_you_mean"])  # a correct song name is not a typo

    def test_no_chip_falls_back_when_preferred_language_has_nothing(self):
        data = self.search(q="Kesariya", pref_lang="tamil")
        self.assertIn("saavn_k1", [s["id"] for s in data["songs"]])

    def test_language_chip_stays_strict(self):
        data = self.search(q="Kesariya", lang="tamil", pref_lang="tamil")
        self.assertEqual(data["songs"], [])

    def test_preferred_language_still_wins_when_it_has_results(self):
        data = self.search(q="Hukum", pref_lang="tamil")
        self.assertTrue(data["songs"])
        self.assertTrue(all(s["language"] == "tamil" for s in data["songs"]))

    def test_exact_title_beats_obscure_cover_and_original_is_kept(self):
        data = self.search(q="Shape of You", lang="all", pref_lang="tamil")
        ids = [s["id"] for s in data["songs"]]
        self.assertEqual(ids[0], "saavn_s3")          # Ed Sheeran, earliest release
        self.assertIn("saavn_s1", ids)                # cover still listed, just lower
        self.assertNotIn("saavn_s2", ids)             # later re-listing merged away

    def test_phonetic_key_ignores_romanised_spelling(self):
        self.assertEqual(server._phonetic_key("kannana kanne"), server._phonetic_key("Kannaana Kanney"))
        self.assertEqual(server._phonetic_key("munbey va"), server._phonetic_key("Munbe Vaa"))
        self.assertNotEqual(server._phonetic_key("hukum"), server._phonetic_key("hukam"))

    def test_cover_release_does_not_pass_for_a_movie(self):
        cover = [{"id": "c1", "title": "Naa Ready (Acapella)", "play_count": 69}]
        hit = {"id": "h1", "title": "Naa Ready", "play_count": 35_000_000}
        self.assertFalse(server._album_is_the_better_match(cover, cover + [hit], "naa ready"))
        self.assertTrue(server._album_is_the_better_match([hit], [hit] + cover, "leo"))

    def test_album_that_cannot_load_is_an_error_not_a_blank_album(self):
        for upstream, status in ((None, 502), ({"title": "Leo", "list": []}, 404),
                                 ({"title": "", "list": [{"id": "", "title": ""}]}, 404), ({"list": ["broken"]}, 502)):
            with patch.object(server, "fetch_json_safe", return_value=upstream):
                self.assertEqual(self.client.get("/api/online/album/1").status_code, status)
        ok = {"title": "Leo", "list": [{"id": "1", "title": "Badass"}]}
        with patch.object(server, "fetch_json_safe", return_value=ok):
            res = self.client.get("/api/online/album/1")
        self.assertEqual((res.status_code, len(res.json()["songs"])), (200, 1))

    def test_song_album_prefers_the_movie_over_a_compilation(self):
        song = {"title": 'Hukum (From "Jailer")', "album": "Powerhouse Hits", "album_id": "9", "language": "tamil"}
        known = [song, {"title": "Hukum", "album": "Jailer", "album_id": "7", "language": "telugu"},
                 {"title": "Hukum - Thalaivar", "album": "Jailer", "album_id": "5", "language": "tamil"}]
        albums = {"5": {"title": "Jailer", "list": [{"id": "a", "title": "Kaavaalaa"}, {"id": "b", "title": "Hukum - Thalaivar"}]},
                  "9": {"title": "Powerhouse Hits", "list": [{"id": "c", "title": "Hukum"}, {"id": "d", "title": "X"}]}}
        def fetch(url, timeout=7, retries=2):
            return albums.get(urllib.parse.parse_qs(urllib.parse.urlparse(url).query).get("albumid", [""])[0])
        with patch.object(server, "fetch_json_safe", side_effect=fetch):
            self.assertEqual(server._find_song_album(song, known)["title"], "Jailer")
            self.assertEqual(server._find_song_album(song, [])["title"], "Powerhouse Hits")
            self.assertIsNone(server._find_song_album({"title": "Solo", "album_id": "404"}, []))

    def test_bracketed_title_counts_as_exact_match(self):
        data = self.search(q="Hukum", lang="all", pref_lang="tamil")
        self.assertEqual(data["songs"][0]["id"], "saavn_h1")

    def test_failed_upstream_and_huge_query_do_not_crash(self):
        with patch.object(server, "fetch_json_safe", return_value=None), \
             patch.object(server, "search_youtube_music", return_value=[]):
            res = self.client.get("/api/online/search/all", params={"q": "a" * 5000, "pref_lang": "tamil"})
            auto = self.client.get("/api/online/search/autocomplete", params={"q": "b" * 5000})
        self.assertEqual(res.status_code, 200)
        self.assertEqual(auto.status_code, 200)

    def test_local_library_all_chip_is_not_filtered(self):
        songs = [{"id": "l1", "title": "Local Love", "artist": "A", "album": "", "language": "hindi"}]
        # With no local match the endpoint falls back to online search; keep it offline.
        with patch.dict(server.PLAYLIST_CACHE, {"Mine": {"songs": songs}}, clear=True), \
             patch.object(server, "online_search_all", return_value={"songs": []}):
            all_res = self.client.get("/api/search", params={"q": "love", "lang": "all", "pref_lang": "tamil"}).json()
            ta_res = self.client.get("/api/search", params={"q": "love", "lang": "tamil", "pref_lang": "tamil"}).json()
        self.assertEqual(len(all_res["songs"]), 1)
        self.assertEqual(len(ta_res["songs"]), 0)


class CompressionTests(IsolatedServerTestCase):
    def test_json_is_gzipped_for_clients_that_accept_it(self):
        server.SEARCH_LRU_CACHE.clear()
        payload = {"results": [{"id": str(i), "title": f"Song number {i}"} for i in range(200)]}
        with patch.object(server, "fetch_json_safe", return_value=payload), \
             patch.object(server, "format_saavn_song",
                          side_effect=lambda i: {"id": "saavn_" + i["id"], "title": i["title"], "stream_url": "u"}):
            res = self.client.get("/api/online/search", params={"q": "gzip probe", "n": 200},
                                  headers={"Accept-Encoding": "gzip"})
        self.assertEqual(res.status_code, 200)
        self.assertEqual(res.headers.get("content-encoding"), "gzip")
        self.assertTrue(res.json())  # the test client unzips it again

    def test_streaming_routes_are_never_gzipped(self):
        res = self.client.get("/api/stream/nope/nope.mp3", headers={"Accept-Encoding": "gzip"})
        self.assertNotEqual(res.headers.get("content-encoding"), "gzip")

    def test_ping_still_works(self):
        res = self.client.get("/api/ping", headers={"Accept-Encoding": "gzip"})
        self.assertEqual(res.status_code, 200)
        self.assertIn("musiqora", res.text.lower())


class ClientErrorReportTests(IsolatedServerTestCase):
    def setUp(self):
        super().setUp()
        server.CLIENT_ERROR_LIMITS.clear()

    def test_report_is_accepted_and_clipped(self):
        with self.assertLogs("musiqora", level="ERROR") as logs:
            res = self.client.post("/api/client-errors", json={
                "platform": "web", "kind": "error", "message": "x" * 5000, "stack": "s" * 20000, "line": "12"})
        self.assertEqual(res.status_code, 200)
        logged = "\n".join(logs.output)
        self.assertIn("x" * 500, logged)
        self.assertNotIn("x" * 501, logged)

    def test_bad_body_does_not_crash(self):
        with self.assertLogs("musiqora", level="ERROR"):
            res = self.client.post("/api/client-errors", content=b"not json", headers={"Content-Type": "application/json"})
        self.assertEqual(res.status_code, 200)

    def test_rate_limited_per_device(self):
        with self.assertLogs("musiqora", level="ERROR"):
            codes = [self.client.post("/api/client-errors", json={"message": f"m{i}"}).status_code
                     for i in range(server.CLIENT_ERROR_MAX_PER_MINUTE + 3)]
        self.assertEqual(codes.count(429), 3)


class SongLinkAndCacheTests(IsolatedServerTestCase):
    def setUp(self):
        super().setUp()
        server.SEARCH_LRU_CACHE.clear()
        server.RECO_LRU_CACHE.clear()

    def fmt(self, item):
        return {"id": "saavn_" + item["id"], "raw_id": item["id"], "title": item["title"], "artist": "A", "stream_url": "u"}

    def test_song_link_lookup(self):
        payload = {"songs": [{"id": "AbC_12", "title": "Shared Song"}]}
        with patch.object(server, "fetch_json_safe", return_value=payload) as fetch, \
             patch.object(server, "format_saavn_song", side_effect=self.fmt):
            first = self.client.get("/api/online/song/saavn_AbC_12")
            again = self.client.get("/api/online/song/AbC_12")
        self.assertEqual(first.status_code, 200)
        self.assertEqual(first.json()["title"], "Shared Song")
        self.assertEqual(again.json()["id"], "saavn_AbC_12")
        self.assertEqual(fetch.call_count, 1)  # second call served from cache

    def test_song_link_rejects_bad_ids_and_missing_songs(self):
        with patch.object(server, "fetch_json_safe", return_value={}):
            self.assertEqual(self.client.get("/api/online/song/bad%20id%3B").status_code, 400)
            self.assertEqual(self.client.get("/api/online/song/Nope123").status_code, 404)

    def test_recommendations_are_cached_and_not_shared_by_reference(self):
        raw = {"list": [{"id": str(i), "title": f"Reco {i}"} for i in range(6)]}
        with patch.object(server, "_resolve_raw_saavn_id", return_value="seed1"), \
             patch.object(server, "fetch_json_safe", return_value=raw) as fetch, \
             patch.object(server, "format_saavn_song", side_effect=self.fmt):
            first = server.online_recommendations(song_id="seed1", title="Seed", artist="A")
            first["recommendations"][0]["recommendation_reason"] = "changed by a caller"
            second = server.online_recommendations(song_id="seed1", title="Seed", artist="A")
        self.assertEqual(fetch.call_count, 1)
        self.assertEqual(len(second["recommendations"]), 6)
        self.assertNotIn("recommendation_reason", second["recommendations"][0])


class PastedListTests(IsolatedServerTestCase):
    def test_pasted_songs_keep_their_order_even_when_one_fails(self):
        def slow_lookup(track, preferred_lang=""):
            if track["title"] == "Two":
                raise RuntimeError("lookup failed")
            time.sleep(0.15 if track["title"] == "One" else 0)
            return {"id": track["title"], "title": track["title"], "artist": "", "stream_url": "x"}
        with patch.object(server, "resolve_track_to_song", slow_lookup):
            res = self.client.post("/api/playlist/import/text/stream", json={"name": "L", "text": "One - A\nTwo - B\nThree - C"})
        done = json.loads(res.text.strip().split("data: ")[-1])
        self.assertEqual(done["type"], "complete")
        self.assertEqual([s["title"] for s in done["playlist"]["songs"]], ["One", "Two", "Three"])


class PlaylistImportTests(IsolatedServerTestCase):
    """Uses song data shaped like real JioSaavn results; no network."""

    def saavn(self, title, artist, album, language="tamil", sid="1"):
        return {"id": "saavn_" + sid, "title": title, "artist": artist, "album": album,
                "language": language, "duration_seconds": 240, "stream_url": "https://x/s.mp4"}

    def resolve(self, track, results, preferred_lang=""):
        calls = []
        def fake_search(q, n=5, type="songs"):
            calls.append(q)
            return results(q) if callable(results) else results
        with patch.object(server, "online_search", side_effect=fake_search), \
             patch.object(server, "search_youtube_music", return_value=[]) as yt, \
             patch.object(server, "search_itunes", return_value=[]) as itunes, \
             patch.object(server, "_infer_source_language_from_catalog", return_value=""):
            song = server.resolve_track_to_song_safely(track, 1, preferred_lang)
        return song, calls, yt.call_count + itunes.call_count

    def test_youtube_titles_are_cleaned(self):
        cases = {
            "Senjitaley Video": "Senjitaley",
            "Hey Mama Video Song": "Hey Mama",
            "KannazhagaVideo": "Kannazhaga",
            "Alladhe Siragiye Official Tamil Song Video": "Alladhe Siragiye",
            "Why This Kolaveri Di | Official Video": "Why This Kolaveri Di",
            "Video Killed the Radio Star": "Video Killed the Radio Star",
            "Perfect": "Perfect",
        }
        for raw, expected in cases.items():
            self.assertEqual(server.strip_video_title_noise(raw), expected, raw)
        self.assertTrue(server.is_record_label_name("Think Music India"))
        self.assertTrue(server.is_record_label_name("T-Series"))
        self.assertFalse(server.is_record_label_name("Anirudh Ravichander"))

    def test_movie_name_in_artist_field_matches(self):
        hit = self.saavn("Thangamey", "Anirudh Ravichander", "Naanum Rowdy Dhaan")
        song, _, _ = self.resolve({"title": "Thangamey", "artist": "Naanum Rowdy Dhaan"}, [hit])
        self.assertTrue(song["matched"])
        self.assertEqual(song["id"], "saavn_1")

    def test_short_movie_name_and_video_suffix(self):
        hit = self.saavn("Kannazhaga (The Kiss of Love)", "Dhanush, Anirudh Ravichander", "3")
        song, _, _ = self.resolve({"title": "KannazhagaVideo", "artist": "3"}, [hit])
        self.assertTrue(song["matched"])

    def test_swapped_song_and_movie(self):
        hit = self.saavn('Kadhal Kan Kattudhe (From "Kaaki Sattai")', "Anirudh Ravichander",
                         "Kaaki Sattai (Original Motion Picture Soundtrack)")
        results = lambda q: [hit] if q.lower().startswith("kadhal") else []
        song, _, _ = self.resolve({"title": "Kaaki Sattai", "artist": "Kadhal Kan Kattudhe"}, results)
        self.assertTrue(song["matched"])
        self.assertEqual(song["original_title"], "Kaaki Sattai")

    def test_wrong_artist_is_still_rejected(self):
        hit = self.saavn("Thangamey", "Murugavel", "Paava Kadhaigal")
        song, _, _ = self.resolve({"title": "Thangamey", "artist": "Naanum Rowdy Dhaan"}, [hit])
        self.assertFalse(song["matched"])

    def test_chosen_language_falls_back_to_original(self):
        hit = self.saavn("Perfect", "Ed Sheeran", "Divide", language="english")
        song, _, _ = self.resolve({"title": "Perfect", "artist": "Ed Sheeran"}, [hit], preferred_lang="tamil")
        self.assertTrue(song["matched"])
        self.assertTrue(song.get("language_fallback"))

    def test_confident_jiosaavn_match_skips_slower_sources(self):
        hit = self.saavn("Perfect", "Ed Sheeran", "Divide", language="english")
        song, calls, slow_calls = self.resolve({"title": "Perfect", "artist": "Ed Sheeran"}, [hit])
        self.assertTrue(song["matched"])
        self.assertEqual(len(calls), 1)
        self.assertEqual(slow_calls, 0)

    def test_apple_music_album_page(self):
        data = {"data": [{"intent": {}, "data": {
            "canonicalURL": "https://music.apple.com/us/album/divide-deluxe/1193701079",
            "seoData": {},
            "sections": [
                {"itemKind": "containerDetailHeaderLockup", "id": "album-detail-header-section - 1",
                 "items": [{"title": "÷ (Deluxe)", "subtitleLinks": [{"title": "Ed Sheeran"}],
                            "artwork": {"dictionary": {"url": "https://img/{w}x{h}.{f}"}}}]},
                {"itemKind": "trackLockup", "id": "track-list - 1", "items": [
                    {"title": "Eraser", "duration": 227000, "artwork": None, "subtitleLinks": None},
                    {"title": "Castle on the Hill", "duration": 261154, "artwork": None},
                ]},
                {"itemKind": "squareLockup", "id": "other-versions", "items": [{"title": "÷"}]},
                {"itemKind": "verticalVideoLockup", "id": "video", "items": [{"title": "Perfect (Video)"}]},
            ]}}]}
        parsed = server.parse_apple_music_server_data(data)
        self.assertEqual(parsed["name"], "÷ (Deluxe)")
        self.assertEqual([t["title"] for t in parsed["tracks"]], ["Eraser", "Castle on the Hill"])
        self.assertEqual(parsed["tracks"][0]["artist"], "Ed Sheeran")
        self.assertEqual(parsed["tracks"][0]["album"], "÷ (Deluxe)")
        self.assertEqual(parsed["tracks"][1]["duration_ms"], 261154)
        self.assertEqual(parsed["cover_url"], "https://img/300x300.jpg")

    def test_dead_and_empty_links_give_clear_messages(self):
        with patch.object(server, "parse_external_playlist", side_effect=OSError("HTTP Error 404")):
            r = self.client.get("/api/playlist/import", params={"url": "https://music.apple.com/in/album/x/1"})
        self.assertEqual(r.status_code, 400)
        with patch.object(server, "parse_external_playlist", return_value={"platform": "Spotify", "tracks": []}):
            r = self.client.get("/api/playlist/import", params={"url": "https://open.spotify.com/playlist/abc"})
        self.assertEqual(r.status_code, 400)
        self.assertIn("private", r.json()["detail"])


class ResponseCacheTests(IsolatedServerTestCase):
    def setUp(self):
        super().setUp()
        server.SEARCH_LRU_CACHE.clear()
        server._LAST_GOOD_RESPONSES.clear()

    def test_featured_is_cached(self):
        good = [{"id": "1", "title": "Hot Hits"}]
        with patch.object(server, "_fetch_online_featured", return_value=good) as fetch:
            self.assertEqual(self.client.get("/api/online/featured?languages=tamil").json(), good)
            self.assertEqual(self.client.get("/api/online/featured?languages=tamil").json(), good)
        self.assertEqual(fetch.call_count, 1)

    def test_last_good_copy_is_served_when_source_fails(self):
        good = {"id": "9", "title": "Mix", "songs": [{"id": "saavn_a"}]}
        with patch.object(server, "_fetch_online_playlist_detail", return_value=good):
            self.client.get("/api/online/playlist/9")
        server.SEARCH_LRU_CACHE.clear()  # cache expired
        with patch.object(server, "_fetch_online_playlist_detail", return_value={"id": "9", "songs": []}):
            again = self.client.get("/api/online/playlist/9").json()
        self.assertEqual(again["songs"], [{"id": "saavn_a"}])

    def test_failed_lyrics_are_not_cached(self):
        empty = {"synced": False, "lines": []}
        found = {"synced": True, "lines": [{"time": 1, "text": "hi"}]}
        with patch.object(server, "_fetch_online_lyrics", side_effect=[empty, found]) as fetch:
            self.assertEqual(self.client.get("/api/online/lyrics?track=A&artist=B").json(), empty)
            self.assertEqual(self.client.get("/api/online/lyrics?track=A&artist=B").json(), found)
            self.assertEqual(self.client.get("/api/online/lyrics?track=A&artist=B").json(), found)
        self.assertEqual(fetch.call_count, 2)

    def test_bad_playlist_id_is_rejected_without_fetching(self):
        with patch.object(server, "_fetch_online_playlist_detail") as fetch:
            r = self.client.get("/api/online/playlist/bad%20id%3B")
        self.assertEqual(r.json()["songs"], [])
        fetch.assert_not_called()


class HomeBrowseTests(IsolatedServerTestCase):
    def setUp(self):
        super().setUp()
        server.SEARCH_LRU_CACHE.clear()
        server._LAST_GOOD_RESPONSES.clear()

    def test_browse_formats_items_and_uses_language_cookie(self):
        raw = [
            {"id": "11", "type": "playlist", "title": "Tamil: India Superhits Top 50", "image": "https://c.saavncdn.com/a-150x150.jpg"},
            {"id": "22", "type": "album", "title": "KING", "subtitle": "", "year": "2026", "more_info": {"song_count": "9"}},
            {"id": "ab_C", "type": "song", "title": "Aachi &quot;Aachi&quot;", "subtitle": "A.R. Rahman"},
            {"id": "33", "type": "radio_station", "title": "Not shown"},
        ]
        captured = {}

        class FakeResp:
            def __init__(self, body): self.body = body
            def read(self): return self.body
            def __enter__(self): return self
            def __exit__(self, *a): return False

        def fake_urlopen(req, timeout=0):
            captured["cookie"] = req.get_header("Cookie")
            return FakeResp(json.dumps({"data": raw}).encode())

        with patch.object(server.urllib.request, "urlopen", side_effect=fake_urlopen):
            r = self.client.get("/api/online/browse?section=new_releases&languages=tamil,english,klingon")
        items = r.json()
        self.assertEqual(captured["cookie"], "L=tamil%2Cenglish")
        self.assertEqual([i["type"] for i in items], ["playlist", "album", "song"])
        self.assertEqual(items[0]["cover_url"], "https://c.saavncdn.com/a-500x500.jpg")
        self.assertEqual(items[1]["subtitle"], "Album · 2026")
        self.assertEqual(items[1]["track_count"], 9)
        self.assertEqual(items[2]["title"], 'Aachi "Aachi"')

    def test_browse_rejects_unknown_section(self):
        self.assertEqual(self.client.get("/api/online/browse?section=secrets").status_code, 400)

    def test_artist_image_needs_exact_name(self):
        results = {"results": [
            {"name": "Rehman", "image": "https://c.saavncdn.com/rehman-50x50.jpg"},
            {"name": "A.R. Rahman", "image": "https://c.saavncdn.com/artists/AR_Rahman-50x50.jpg"},
        ]}
        with patch.object(server, "fetch_json_safe", return_value=results) as fetch:
            first = self.client.get("/api/online/artist-image?name=A.R.%20Rahman").json()
            again = self.client.get("/api/online/artist-image?name=A.R.%20Rahman").json()
        self.assertEqual(first["image"], "https://c.saavncdn.com/artists/AR_Rahman-500x500.jpg")
        self.assertEqual(again, first)
        self.assertEqual(fetch.call_count, 1)
        with patch.object(server, "fetch_json_safe", return_value=results):
            miss = self.client.get("/api/online/artist-image?name=Unknown%20Singer").json()
        self.assertEqual(miss["image"], "")


class AccountManagementTests(IsolatedServerTestCase):
    def gmail(self, email="dev@example.com", **extra):
        body = {"email": email, "device_secret": "device-key-123", **extra}
        return self.client.post("/api/auth/gmail", json=body)

    def auth(self, token):
        return {"Authorization": f"Bearer {token}"}

    def test_device_account_reports_no_password_until_one_is_set(self):
        r = self.gmail()
        self.assertFalse(r.json()["user"]["has_password"])
        token = r.json()["token"]
        self.assertFalse(self.client.get("/api/auth/me", headers=self.auth(token)).json()["user"]["has_password"])
        r = self.client.post("/api/auth/password", headers=self.auth(token), json={"new_password": "new-long-pass"})
        self.assertEqual(r.status_code, 200)
        self.assertTrue(self.client.get("/api/auth/me", headers=self.auth(token)).json()["user"]["has_password"])
        # And the password now signs in, on any phone.
        r = self.client.post("/api/auth/login", json={"identifier": "dev@example.com", "password": "new-long-pass"})
        self.assertEqual(r.status_code, 200)

    def test_new_gmail_account_with_password_is_password_protected(self):
        r = self.gmail("pw@example.com", password="typed-password")
        self.assertTrue(r.json()["user"]["has_password"])
        r = self.client.post("/api/auth/login", json={"identifier": "pw@example.com", "password": "typed-password"})
        self.assertEqual(r.status_code, 200)

    def test_login_does_not_reveal_which_accounts_exist(self):
        self.client.post("/api/auth/register", json={"username": "erin", "email": "erin@example.com", "password": "long-enough"})
        missing = self.client.post("/api/auth/login", json={"identifier": "nobody@example.com", "password": "whatever1"})
        wrong = self.client.post("/api/auth/login", json={"identifier": "erin@example.com", "password": "wrong-pass"})
        self.assertEqual(missing.status_code, 401)
        self.assertEqual(missing.json()["detail"], wrong.json()["detail"])

    def test_session_in_use_is_extended(self):
        token = self.gmail().json()["token"]
        soon = (server.utcnow_naive() + server.timedelta(days=2)).isoformat()
        conn = server.get_db_connection()
        conn.execute("UPDATE sessions SET expires_at = ? WHERE token = ?", (soon, token))
        conn.commit()
        self.assertTrue(self.client.get("/api/auth/me", headers=self.auth(token)).json()["authenticated"])
        row = conn.execute("SELECT expires_at FROM sessions WHERE token = ?", (token,)).fetchone()
        conn.close()
        left = server.datetime.fromisoformat(str(row[0])) - server.utcnow_naive()
        self.assertGreater(left.days, 25)

    def test_delete_removes_preferences_and_shared_playlists(self):
        r = self.gmail()
        token, uid = r.json()["token"], r.json()["user"]["id"]
        self.client.put("/api/auth/preferences", headers=self.auth(token), json={"languages": ["tamil"], "moods": [], "artists": []})
        conn = server.get_db_connection()
        conn.execute("INSERT INTO shared_playlists (share_code, name, owner_id) VALUES (?, ?, ?)", ("SHARE1", "Mine", uid))
        conn.commit()
        self.assertEqual(self.client.post("/api/auth/delete", headers=self.auth(token)).status_code, 200)
        self.assertIsNone(conn.execute("SELECT 1 FROM user_preferences WHERE user_id = ?", (str(uid),)).fetchone())
        self.assertIsNone(conn.execute("SELECT 1 FROM shared_playlists WHERE owner_id = ?", (uid,)).fetchone())
        self.assertIsNone(conn.execute("SELECT 1 FROM users WHERE id = ?", (uid,)).fetchone())
        conn.close()

    def test_password_reset_code(self):
        self.client.post("/api/auth/register", json={"username": "fay", "email": "fay@example.com", "password": "old-password"})
        old_token = self.client.post("/api/auth/login", json={"identifier": "fay", "password": "old-password"}).json()["token"]
        code = server.make_password_reset_code("FAY@example.com")["code"]

        bad = self.client.post("/api/auth/reset-password", json={"identifier": "fay", "code": "AAAAA-BBBBB", "new_password": "brand-new-pw"})
        self.assertEqual(bad.status_code, 400)
        ok = self.client.post("/api/auth/reset-password", json={"identifier": "fay", "code": code.lower().replace("-", ""), "new_password": "brand-new-pw"})
        self.assertEqual(ok.status_code, 200, ok.text)
        # Old sign-ins are gone, the new password works, the old one and the code don't.
        self.assertFalse(self.client.get("/api/auth/me", headers=self.auth(old_token)).json()["authenticated"])
        self.assertEqual(self.client.post("/api/auth/login", json={"identifier": "fay", "password": "brand-new-pw"}).status_code, 200)
        self.assertEqual(self.client.post("/api/auth/login", json={"identifier": "fay", "password": "old-password"}).status_code, 401)
        again = self.client.post("/api/auth/reset-password", json={"identifier": "fay", "code": code, "new_password": "another-pw1"})
        self.assertEqual(again.status_code, 400)

    def test_reset_code_expires(self):
        self.client.post("/api/auth/register", json={"username": "gus", "email": "gus@example.com", "password": "old-password"})
        now = time.time()
        with patch.object(server.time, "time", return_value=now - 3 * 3600):
            code = server.make_password_reset_code("gus")["code"]
        r = self.client.post("/api/auth/reset-password", json={"identifier": "gus", "code": code, "new_password": "brand-new-pw"})
        self.assertEqual(r.status_code, 400)

    def test_admin_reset_code_endpoint_needs_admin_token(self):
        self.client.post("/api/auth/register", json={"username": "hal", "email": "hal@example.com", "password": "old-password"})
        headers = {"x-forwarded-for": "203.0.113.9"}
        with patch.dict(os.environ, {"MUSIQORA_ADMIN_TOKEN": "s3cret"}):
            denied = self.client.post("/api/admin/password-reset-code", headers=headers, json={"identifier": "hal"})
            allowed = self.client.post("/api/admin/password-reset-code", headers={**headers, "x-admin-token": "s3cret"}, json={"identifier": "hal"})
        self.assertEqual(denied.status_code, 403)
        self.assertEqual(allowed.status_code, 200)
        self.assertRegex(allowed.json()["code"], r"^[A-Z2-9]{5}-[A-Z2-9]{5}$")



class ReplacementSongTests(unittest.TestCase):
    """A broken song may only be replaced by the same song, never by another one."""

    def resolve(self, found, **wanted):
        with patch.object(server, "online_search", return_value=found), \
                patch.object(server, "search_youtube_music", return_value=[]), \
                patch.object(server, "search_itunes", return_value=[]):
            return server.resolve_audio(**wanted)

    def song(self, title, artist="Someone"):
        return {"title": title, "artist": artist, "stream_url": "https://cdn.example/" + title}

    def test_a_different_song_is_not_used(self):
        res = self.resolve([self.song("Apna Bana Le", "Arijit Singh")], title="Mockingbird", artist="Arijit Singh")
        self.assertFalse(res["found"])

    def test_the_right_artist_comes_first(self):
        res = self.resolve([self.song("Hello", "Cover Band"), self.song("Hello", "Adele")], title="Hello", artist="Adele")
        self.assertEqual(res["artist"], "Adele")

    def test_spelling_and_extra_words_are_accepted(self):
        for wanted, found in (("Munbe Vaa", "Munbey Va"), ('Chaleya (From "Jawan")', "Chaleya"),
                              ("Kesariya - From Brahmastra", "Kesariya"), ("Kun Faya", "Kun Faya Kun"),
                              ("முன்பே வா", "Munbe Vaa")):
            self.assertTrue(self.resolve([self.song(found)], title=wanted)["found"], wanted)

    def test_the_sung_version_comes_before_an_instrumental(self):
        res = self.resolve([self.song("Munbe Vaa Instrumental", "A.R. Rahman"), self.song("Munbe Vaa", "Shreya")],
                           title="Munbe Vaa", artist="A.R. Rahman")
        self.assertEqual(res["title"], "Munbe Vaa")

    def test_downloads_are_sent_to_the_audio(self):
        with patch.object(server, "online_search", return_value=[self.song("Hello")]):
            res = server.resolve_audio_endpoint(title="Hello", redirect=True)
        self.assertEqual((res.status_code, res.headers["location"]), (307, "https://cdn.example/Hello"))

    def test_a_plain_search_still_takes_the_best_result(self):
        self.assertTrue(self.resolve([self.song("Anything")], query="some words")["found"])



if __name__ == "__main__":
    unittest.main()
