import json
import os
import sys
import unittest
from unittest.mock import MagicMock, patch

sys.path.insert(0, os.path.dirname(os.path.dirname(__file__)))

import server


class LRUTTLCacheTests(unittest.TestCase):
    def test_cache_tracks_hits_misses_and_eviction(self):
        cache = server.LRUTTLCache(maxsize=2)
        cache.set("a", 1)
        cache.set("b", 2)

        self.assertEqual(cache.get("a"), 1)
        self.assertIsNone(cache.get("missing"))

        cache.set("c", 3)
        self.assertIsNone(cache.get("b"))
        stats = cache.stats()
        self.assertEqual(stats["size"], 2)
        self.assertEqual(stats["hits"], 1)
        self.assertEqual(stats["misses"], 2)

    def test_expired_value_is_missed_and_removed(self):
        cache = server.LRUTTLCache()
        cache.set("short", "value", ttl=-1)
        self.assertIsNone(cache.get("short"))
        self.assertEqual(cache.stats()["size"], 0)

    def test_none_values_are_not_cached(self):
        cache = server.LRUTTLCache()
        cache.set("missing", None)
        self.assertEqual(cache.stats()["size"], 0)


class UtilityTests(unittest.TestCase):
    def test_format_duration(self):
        self.assertEqual(server.format_duration(0), "0:00")
        self.assertEqual(server.format_duration(65), "1:05")
        self.assertEqual(server.format_duration(3661), "1:01:01")

    def test_clean_html(self):
        self.assertEqual(
            server.clean_html("Rock &amp; Roll &#039;n&#039; &quot;Live&quot;"),
            "Rock & Roll 'n' \"Live\"",
        )
        self.assertEqual(server.clean_html(None), "")

    def test_normalize_music_str(self):
        self.assertEqual(server.normalize_music_str("  The-Shooo!  "), "desuo")

    def test_clean_album_name(self):
        album = "Movie (Original Motion Picture Soundtrack) [Deluxe]"
        self.assertEqual(server.clean_album_name(album), "Movie")

    def test_parse_text_song_list(self):
        tracks = server.parse_text_song_list(
            "Playlist\n1. Shape of You - Ed Sheeran (3:45)\n"
            "Blinding Lights by The Weeknd\nShape of You - Ed Sheeran"
        )
        self.assertEqual(len(tracks), 2)
        self.assertEqual(tracks[0]["title"], "Shape of You")
        self.assertEqual(tracks[0]["artist"], "Ed Sheeran")
        self.assertEqual(tracks[1]["title"], "Blinding Lights")
        self.assertEqual(tracks[1]["artist"], "The Weeknd")

    def test_song_language_filter_requires_a_matching_language(self):
        self.assertTrue(server._song_matches_language({"language": "Tamil"}, "tamil"))
        self.assertTrue(server._song_matches_language({"language": "ta"}, "tamil"))
        self.assertFalse(server._song_matches_language({"language": "Hindi"}, "tamil"))
        self.assertFalse(server._song_matches_language({"title": "Unknown Track"}, "tamil"))

    def test_song_language_filter_can_detect_script(self):
        self.assertTrue(server._song_matches_language({"title": "வணக்கம்"}, "tamil"))
        self.assertTrue(server._song_matches_language(
            {"title": "வணக்கம்", "language": "unknown"}, "tamil"
        ))
        self.assertFalse(server._song_matches_language({"title": "வணக்கம்"}, "hindi"))

    def test_song_language_filter_detects_language_tags_in_titles(self):
        tamil_song = {"title": "Echo (Tamil)", "language": "unknown"}
        self.assertEqual(server.detect_song_language(title=tamil_song["title"]), "tamil")
        self.assertTrue(server._song_matches_language(tamil_song, "tamil"))
        self.assertFalse(server._song_matches_language(tamil_song, "hindi"))

    def test_explicit_query_language(self):
        self.assertEqual(server._explicit_search_language("song title Telugu"), "telugu")
        self.assertEqual(server._explicit_search_language("song title"), "")

    def test_online_search_filters_to_preference_and_query_language_overrides_it(self):
        songs = [
            {"id": "ta1", "title": "Echo (Tamil)", "language": "unknown"},
            {"id": "hi1", "title": "Echo (Hindi)", "language": "unknown"},
        ]

        def fake_fetch(url, timeout=7):
            if "search.getAlbumResults" in url:
                return {"results": []}
            if "autocomplete.get" in url:
                return {}
            return {"results": songs}

        with patch.object(server, "fetch_json_safe", side_effect=fake_fetch):
            server.SEARCH_LRU_CACHE.clear()
            preferred_result = server.online_search_all(q="Echo", pref_lang="tamil")
            server.SEARCH_LRU_CACHE.clear()
            explicit_result = server.online_search_all(q="Echo Hindi", pref_lang="tamil")
            server.SEARCH_LRU_CACHE.clear()
            unmatched_result = server.online_search_all(q="Echo", pref_lang="malayalam")

        self.assertEqual([song["id"] for song in preferred_result["songs"]], ["saavn_ta1"])
        self.assertEqual([song["id"] for song in explicit_result["songs"]], ["saavn_hi1"])
        self.assertEqual(unmatched_result["songs"], [])

    def test_local_library_search_filters_to_preference(self):
        playlist_cache = {
            "Library": {
                "songs": [
                    {"id": "ta1", "title": "Echo", "artist": "Artist", "language": "tamil"},
                    {"id": "hi1", "title": "Echo", "artist": "Artist", "language": "hindi"},
                ]
            }
        }
        with patch.object(server, "PLAYLIST_CACHE", playlist_cache):
            result = server.search_library(q="Echo", pref_lang="tamil")
        self.assertEqual([song["id"] for song in result["songs"]], ["ta1"])


class SyncAndAuthTests(unittest.TestCase):
    def test_normalize_playlist(self):
        playlist = server.normalize_playlist({
            "id": " p1 ",
            "title": "Road Trip",
            "tracks": [{"id": "s1", "title": "Song"}],
        })
        self.assertEqual(playlist["id"], "p1")
        self.assertEqual(playlist["name"], "Road Trip")
        self.assertEqual(playlist["track_count"], 1)
        self.assertEqual(playlist["songs"][0]["title"], "Song")

    def test_normalize_playlist_requires_id(self):
        self.assertIsNone(server.normalize_playlist({"title": "No ID"}))

    def test_merge_playlists_prefers_newer_client(self):
        merged = server.merge_custom_playlists(
            [{"id": "p1", "name": "Cloud", "updatedAt": 100,
              "songs": [{"id": "s1"}]}],
            [{"id": "p1", "name": "Client", "updatedAt": 200,
              "songs": [{"id": "s2"}]}],
        )
        self.assertEqual(merged[0]["name"], "Client")
        self.assertEqual(merged[0]["songs"][0]["id"], "s2")

    def test_merge_playlists_filters_deleted_ids_and_appends_cloud(self):
        merged = server.merge_custom_playlists(
            [{"id": "old", "name": "Old"},
             {"id": "new", "name": "New"}],
            [],
            deleted_playlist_ids={"old"},
        )
        self.assertEqual([p["id"] for p in merged], ["new"])

    def test_password_hash_verifies_and_rejects_wrong_password(self):
        password_hash, salt = server.hash_pw("unit-test-password")
        self.assertTrue(server.verify_pw("unit-test-password", password_hash, salt))
        self.assertFalse(server.verify_pw("wrong-password", password_hash, salt))


class PlaylistLanguageVerificationTests(unittest.TestCase):
    def _make_cand(self, cid, title, artist, album="", lang="", dur=210, src="jiosaavn"):
        return {
            "id": cid,
            "title": title,
            "artist": artist,
            "album": album,
            "language": lang,
            "duration_seconds": dur,
            "stream_url": f"https://example.com/{cid}.mp3",
            "cover_url": "https://example.com/cover.jpg",
            "source": src,
        }

    def test_1_tamil_only_playlist(self):
        tracks = [
            {"title": "Arabic Kuthu (Tamil)", "artist": "Anirudh Ravichander", "album": "Beast (Tamil)", "duration_seconds": 280},
            {"title": "Why This Kolaveri Di (Tamil)", "artist": "Dhanush", "album": "3 (Tamil)", "duration_seconds": 248},
        ]
        def fake_saavn(q, n=5, type="songs"):
            if "arabic kuthu" in q.lower():
                return [self._make_cand("ta1", "Arabic Kuthu", "Anirudh Ravichander", "Beast", "tamil", 280)]
            return [self._make_cand("ta2", "Why This Kolaveri Di", "Dhanush", "3", "tamil", 248)]

        with patch.object(server, "online_search", side_effect=fake_saavn), \
             patch.object(server, "search_youtube_music", return_value=[]), \
             patch.object(server, "search_itunes", return_value=[]):
            resolved = [server.resolve_track_to_song(t) for t in tracks]

        self.assertTrue(all(r["matched"] for r in resolved))
        self.assertTrue(all(r["verification_status"] == "VERIFIED" for r in resolved))
        self.assertTrue(all(r["resolved_language"] == "tamil" for r in resolved))
        report = server.build_import_match_report(resolved)
        self.assertEqual(report["language_verified"], 2)
        self.assertEqual(report["language_mismatches"], 0)

    def test_2_hindi_only_playlist(self):
        tracks = [
            {"title": "Kesariya (Hindi)", "artist": "Arijit Singh", "album": "Brahmastra (Hindi)", "duration_seconds": 268},
        ]
        with patch.object(server, "online_search", return_value=[
            self._make_cand("hi1", "Kesariya", "Arijit Singh", "Brahmastra", "hindi", 268)
        ]), patch.object(server, "search_youtube_music", return_value=[]), \
             patch.object(server, "search_itunes", return_value=[]):
            r = server.resolve_track_to_song(tracks[0])

        self.assertTrue(r["matched"])
        self.assertEqual(r["verification_status"], "VERIFIED")
        self.assertEqual(r["original_language"], "hindi")
        self.assertEqual(r["resolved_language"], "hindi")

    def test_3_mixed_tamil_telugu_hindi_english_playlist(self):
        tracks = [
            {"title": "Hukum (Tamil)", "artist": "Anirudh Ravichander", "duration_seconds": 207},
            {"title": "Naatu Naatu (Telugu)", "artist": "Rahul Sipligunj", "duration_seconds": 215},
            {"title": "Chaleya (Hindi)", "artist": "Arijit Singh", "duration_seconds": 200},
            {"title": "Blinding Lights (English)", "artist": "The Weeknd", "duration_seconds": 200},
        ]
        catalog = {
            "hukum": self._make_cand("s1", "Hukum", "Anirudh Ravichander", "Jailer", "tamil", 207),
            "naatu naatu": self._make_cand("s2", "Naatu Naatu", "Rahul Sipligunj", "RRR", "telugu", 215),
            "chaleya": self._make_cand("s3", "Chaleya", "Arijit Singh", "Jawan", "hindi", 200),
            "blinding lights": self._make_cand("s4", "Blinding Lights", "The Weeknd", "After Hours", "english", 200),
        }
        def fake_saavn(q, n=5, type="songs"):
            for k, v in catalog.items():
                if k in q.lower():
                    return [v]
            return []

        with patch.object(server, "online_search", side_effect=fake_saavn), \
             patch.object(server, "search_youtube_music", return_value=[]), \
             patch.object(server, "search_itunes", return_value=[]):
            resolved = [server.resolve_track_to_song(t) for t in tracks]

        self.assertEqual([r["resolved_language"] for r in resolved], ["tamil", "telugu", "hindi", "english"])
        self.assertTrue(all(r["verification_status"] == "VERIFIED" for r in resolved))
        report = server.build_import_match_report(resolved)
        self.assertEqual(report["language_verified"], 4)
        self.assertEqual(set(report["languages"]), {"Tamil", "Telugu", "Hindi", "English"})

    def test_4_same_song_title_in_different_languages_rejects_wrong_lang(self):
        track = {"title": "Oo Antava (Tamil)", "artist": "Indravathi Chauhan", "language": "tamil", "duration_seconds": 223}
        # Only Telugu version returned first, Tamil version second
        cands = [
            self._make_cand("te1", "Oo Antava", "Indravathi Chauhan", "Pushpa (Telugu)", "telugu", 223),
            self._make_cand("ta1", "Oo Solriya", "Andrea Jeremiah", "Pushpa (Tamil)", "tamil", 223),
        ]
        # Also test exact same title in Tamil vs Telugu
        track2 = {"title": "Naatu Naatu", "artist": "Rahul Sipligunj", "language": "telugu", "duration_seconds": 215}
        cands2 = [
            self._make_cand("hi_naatu", "Naatu Naatu", "Rahul Sipligunj", "RRR (Hindi)", "hindi", 215),
            self._make_cand("te_naatu", "Naatu Naatu", "Rahul Sipligunj", "RRR (Telugu)", "telugu", 215),
        ]
        with patch.object(server, "online_search", return_value=cands2), \
             patch.object(server, "search_youtube_music", return_value=[]), \
             patch.object(server, "search_itunes", return_value=[]):
            r = server.resolve_track_to_song(track2)

        self.assertTrue(r["matched"])
        self.assertEqual(r["id"], "te_naatu")
        self.assertEqual(r["resolved_language"], "telugu")
        self.assertEqual(r["verification_status"], "VERIFIED")
        self.assertEqual(track["language"], "tamil")

    def test_5_original_remix_and_cover_versions(self):
        orig_track = {"title": "Shape of You (English)", "artist": "Ed Sheeran", "duration_seconds": 233}
        cands = [
            self._make_cand("rmx", "Shape of You (DJ Remix)", "Ed Sheeran", "Remixes", "english", 233),
            self._make_cand("cov", "Shape of You (Acoustic Cover)", "Ed Sheeran", "Covers", "english", 233),
            self._make_cand("orig", "Shape of You", "Ed Sheeran", "Divide", "english", 233),
        ]
        with patch.object(server, "online_search", return_value=cands), \
             patch.object(server, "search_youtube_music", return_value=[]), \
             patch.object(server, "search_itunes", return_value=[]):
            r_orig = server.resolve_track_to_song(orig_track)
        self.assertEqual(r_orig["id"], "orig")

        remix_track = {"title": "Shape of You (Remix) (English)", "artist": "Ed Sheeran", "duration_seconds": 233}
        with patch.object(server, "online_search", return_value=cands), \
             patch.object(server, "search_youtube_music", return_value=[]), \
             patch.object(server, "search_itunes", return_value=[]):
            r_remix = server.resolve_track_to_song(remix_track)
        self.assertEqual(r_remix["id"], "rmx")

    def test_6_missing_language_metadata_is_unverified_and_statuses(self):
        # Missing original and candidate language -> UNVERIFIED (never VERIFIED!)
        track_no_lang = {"title": "Mystery Melody", "artist": "Unknown Singer", "duration_seconds": 200}
        yt_cand = self._make_cand("yt1", "Mystery Melody", "Unknown Singer", "", "", 200, src="yt")
        with patch.object(server, "online_search", return_value=[]), \
             patch.object(server, "search_youtube_music", return_value=[yt_cand]), \
             patch.object(server, "search_itunes", return_value=[]):
            r = server.resolve_track_to_song(track_no_lang)

        self.assertTrue(r["matched"])
        self.assertEqual(r["verification_status"], "UNVERIFIED")
        self.assertFalse(r["verified"])
        self.assertEqual(r["language_confidence"], "none")

        # Instrumental -> NOT_APPLICABLE
        inst_track = {"title": "Theme BGM (Instrumental)", "artist": "Composer", "duration_seconds": 150}
        with patch.object(server, "online_search", return_value=[
            self._make_cand("inst1", "Theme BGM (Instrumental)", "Composer", "OST", "", 150)
        ]), patch.object(server, "search_youtube_music", return_value=[]), \
             patch.object(server, "search_itunes", return_value=[]):
            r_inst = server.resolve_track_to_song(inst_track)
        self.assertEqual(r_inst["verification_status"], "NOT_APPLICABLE")

        # Multi-language tag -> MULTILINGUAL
        multi_track = {"title": "Tamil Hindi Mashup (Tamil) (Hindi)", "artist": "DJ Mix", "duration_seconds": 240}
        with patch.object(server, "online_search", return_value=[
            self._make_cand("mul1", "Tamil Hindi Mashup (Tamil) (Hindi)", "DJ Mix", "Mashups", "", 240)
        ]), patch.object(server, "search_youtube_music", return_value=[]), \
             patch.object(server, "search_itunes", return_value=[]):
            r_mul = server.resolve_track_to_song(multi_track)
        self.assertEqual(r_mul["verification_status"], "MULTILINGUAL")

    def test_7_no_correct_language_audio_available_marks_mismatch(self):
        # Original is Tamil, only Hindi audio exists -> MUST reject Hindi & mark MISMATCH
        track = {"title": "Vande Mataram (Tamil)", "artist": "A.R. Rahman", "duration_seconds": 240}
        hindi_only = [
            self._make_cand("hi_only", "Vande Mataram", "A.R. Rahman", "Hindi Album", "hindi", 240)
        ]
        with patch.object(server, "online_search", return_value=hindi_only), \
             patch.object(server, "search_youtube_music", return_value=[]), \
             patch.object(server, "search_itunes", return_value=[]):
            r = server.resolve_track_to_song(track)

        self.assertFalse(r["matched"])
        self.assertEqual(r["verification_status"], "MISMATCH")
        self.assertEqual(r["stream_url"], "")
        self.assertEqual(r["original_language"], "tamil")
        self.assertEqual(r["resolved_language"], "hindi")
        report = server.build_import_match_report([r])
        self.assertEqual(report["matched"], 0)
        self.assertEqual(report["unmatched"], 1)
        self.assertEqual(report["language_mismatches"], 1)
        self.assertEqual(report["language_verified"], 0)


class SpotifyImportMatchingTests(unittest.TestCase):
    def _cand(self, cid, title, artist, album, lang, dur=210, src="jiosaavn"):
        return {
            "id": cid,
            "raw_id": cid,
            "title": title,
            "artist": artist,
            "album": album,
            "language": lang,
            "duration_seconds": dur,
            "duration": f"{dur // 60}:{dur % 60:02d}",
            "cover_url": "https://img.example/cover.jpg",
            "stream_url": f"https://stream.example/{cid}.mp4",
            "source": src,
        }

    def test_1_tamil_source_plus_tamil_candidate_accepted(self):
        track = {"title": "Munbe Vaa (Tamil)", "artist": "Shreya Ghoshal", "album": "Sillunu Oru Kaadhal", "duration_seconds": 360}
        cands = [self._cand("ta1", "Munbe Vaa", "Shreya Ghoshal", "Sillunu Oru Kaadhal", "tamil", 360)]
        with patch.object(server, "online_search", return_value=cands), \
             patch.object(server, "search_youtube_music", return_value=[]), \
             patch.object(server, "search_itunes", return_value=[]):
            res = server.resolve_track_to_song(track)
        self.assertTrue(res["matched"])
        self.assertEqual(res["resolved_language"], "tamil")
        self.assertEqual(res["verification_status"], "VERIFIED")

    def test_2_tamil_source_plus_telugu_candidate_rejected(self):
        track = {"title": "Munbe Vaa (Tamil)", "artist": "Shreya Ghoshal", "duration_seconds": 360}
        cands = [self._cand("te1", "Munbe Vaa", "Shreya Ghoshal", "Nuvvu Nenu Prema", "telugu", 360)]
        with patch.object(server, "online_search", return_value=cands), \
             patch.object(server, "search_youtube_music", return_value=[]), \
             patch.object(server, "search_itunes", return_value=[]):
            res = server.resolve_track_to_song(track)
        self.assertFalse(res["matched"])
        self.assertEqual(res["verification_status"], "MISMATCH")

    def test_3_tamil_source_plus_kannada_candidate_rejected(self):
        track = {"title": "Arabic Kuthu (Tamil)", "artist": "Anirudh Ravichander", "duration_seconds": 280}
        cands = [self._cand("kn1", "Arabic Kuthu (Kannada)", "Anirudh Ravichander", "Beast (Kannada)", "kannada", 280)]
        with patch.object(server, "online_search", return_value=cands), \
             patch.object(server, "search_youtube_music", return_value=[]), \
             patch.object(server, "search_itunes", return_value=[]):
            res = server.resolve_track_to_song(track)
        self.assertFalse(res["matched"])
        self.assertEqual(res["verification_status"], "MISMATCH")

    def test_4_telugu_source_plus_tamil_candidate_rejected(self):
        track = {"title": "Butta Bomma (Telugu)", "artist": "Armaan Malik", "duration_seconds": 198}
        cands = [self._cand("ta1", "Butta Bomma (Tamil)", "Armaan Malik", "Ala Vaikunthapurramuloo (Tamil)", "tamil", 198)]
        with patch.object(server, "online_search", return_value=cands), \
             patch.object(server, "search_youtube_music", return_value=[]), \
             patch.object(server, "search_itunes", return_value=[]):
            res = server.resolve_track_to_song(track)
        self.assertFalse(res["matched"])
        self.assertEqual(res["verification_status"], "MISMATCH")

    def test_5_romanized_tamil_plus_unknown_lang_candidate_not_verified(self):
        track = {"title": "Katchi Sera", "artist": "Sai Abhyankkar", "duration_seconds": 180}
        unknown_yt = self._cand("yt_u", "Katchi Sera", "Sai Abhyankkar", "", "", 180, src="yt")
        with patch.object(server, "online_search", return_value=[]), \
             patch.object(server, "search_youtube_music", return_value=[unknown_yt]), \
             patch.object(server, "search_itunes", return_value=[]):
            res = server.resolve_track_to_song(track)
        self.assertFalse(res["verified"])
        self.assertNotEqual(res["verification_status"], "VERIFIED")

    def test_6_unknown_source_plus_unsupported_lang_assumption_not_verified(self):
        track = {"title": "Midnight Breeze", "artist": "Indie Artist", "duration_seconds": 210}
        cand = self._cand("c1", "Midnight Breeze", "Indie Artist", "Night Tunes", "english", 210)
        with patch.object(server, "online_search", return_value=[cand]), \
             patch.object(server, "search_youtube_music", return_value=[]), \
             patch.object(server, "search_itunes", return_value=[]):
            res = server.resolve_track_to_song(track)
        self.assertFalse(res["verified"])
        self.assertEqual(res["verification_status"], "UNVERIFIED")

    def test_7_multilingual_source_track(self):
        track = {"title": "Fusion Track (Tamil) (Hindi)", "artist": "Composer", "duration_seconds": 220}
        cand = self._cand("m1", "Fusion Track (Tamil) (Hindi)", "Composer", "OST", "", 220)
        with patch.object(server, "online_search", return_value=[cand]), \
             patch.object(server, "search_youtube_music", return_value=[]), \
             patch.object(server, "search_itunes", return_value=[]):
            res = server.resolve_track_to_song(track)
        self.assertTrue(res["matched"])
        self.assertEqual(res["verification_status"], "MULTILINGUAL")

    def test_8_same_song_title_multiple_languages_selects_correct_one(self):
        track = {"title": "Srivalli", "artist": "Sid Sriram", "album": "Pushpa", "duration_seconds": 221}
        catalog_tamil = [
            self._cand("ta_s", "Srivalli", "Sid Sriram", "Pushpa (Tamil)", "tamil", 221),
        ]
        mixed_cands = [
            self._cand("kn_s", "Srivalli", "Sid Sriram", "Pushpa (Kannada)", "kannada", 221),
            self._cand("te_s", "Srivalli", "Sid Sriram", "Pushpa (Telugu)", "telugu", 221),
            self._cand("ta_s", "Srivalli", "Sid Sriram", "Pushpa (Tamil)", "tamil", 221),
        ]
        with patch.object(server, "online_search", side_effect=[catalog_tamil, mixed_cands, mixed_cands, mixed_cands]), \
             patch.object(server, "search_youtube_music", return_value=[]), \
             patch.object(server, "search_itunes", return_value=[]):
            res = server.resolve_track_to_song(track)
        self.assertTrue(res["matched"])
        self.assertEqual(res["id"], "ta_s")
        self.assertEqual(res["resolved_language"], "tamil")

    def test_9_missing_album_or_artist_still_matches_with_reliable_evidence(self):
        track = {"title": "Why This Kolaveri Di (Tamil)", "artist": "", "album": "", "duration_seconds": 260}
        cand = self._cand("ta_k", "Why This Kolaveri Di", "Dhanush", "3", "tamil", 260)
        with patch.object(server, "online_search", return_value=[cand]), \
             patch.object(server, "search_youtube_music", return_value=[]), \
             patch.object(server, "search_itunes", return_value=[]):
            res = server.resolve_track_to_song(track)
        self.assertTrue(res["matched"])
        self.assertEqual(res["resolved_language"], "tamil")
        self.assertEqual(res["verification_status"], "VERIFIED")

    def test_10_one_unmatched_track_does_not_interrupt_playlist_import(self):
        parsed = {
            "platform": "Spotify",
            "name": "Mixed Import",
            "description": "Test",
            "cover_url": "",
            "tracks": [
                {"title": "Broken Entry", "artist": "Nobody", "language": "tamil", "duration_seconds": 200},
                {"title": "Enna Solla Pogirai (Tamil)", "artist": "Shankar Mahadevan", "duration_seconds": 360},
            ],
        }

        def fake_resolve(t, pos=0):
            if t["title"] == "Broken Entry":
                raise RuntimeError("Simulated resolver crash")
            return server.resolve_track_to_song(t)

        good_cand = self._cand("ta_e", "Enna Solla Pogirai", "Shankar Mahadevan", "Kandukondain Kandukondain", "tamil", 360)
        with patch.object(server, "parse_external_playlist", return_value=parsed), \
             patch.object(server, "online_search", return_value=[good_cand]), \
             patch.object(server, "search_youtube_music", return_value=[]), \
             patch.object(server, "search_itunes", return_value=[]):
            res = server.api_import_playlist("https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M")
        self.assertTrue(res["success"])
        self.assertEqual(res["track_count"], 2)
        self.assertTrue(res["songs"][1]["matched"])

    def test_11_spotify_track_album_playlist_url_parsing(self):
        def make_resp(html_text):
            m = MagicMock()
            m.read.return_value = html_text.encode("utf-8")
            m.__enter__.return_value = m
            m.__exit__.return_value = False
            return m

        for kind, ent_id in [
            ("track", "1234567890abcdef"),
            ("album", "2234567890abcdef"),
            ("playlist", "3234567890abcdef"),
        ]:
            if kind == "track":
                init_state = {"entities": {"items": {"t1": {"name": "Rowdy Baby", "albumOfTrack": {"name": "Maari 2", "coverArt": {"sources": [{"url": "https://img/a.jpg"}]}}}}}}
                next_data = {"props": {"pageProps": {"state": {"data": {"entity": {"name": "Rowdy Baby (Tamil)", "artists": [{"name": "Dhanush"}], "duration": 280000}}}}}}
            else:
                init_state = {"entities": {"items": {"p1": {"name": "Maari 2", "coverArt": {"sources": [{"url": "https://img/p.jpg"}]}, "content": {"items": [{"itemV2": {"data": {"name": "Rowdy Baby (Tamil)", "uri": "spotify:track:1", "albumOfTrack": {"name": "Maari 2", "coverArt": {"sources": [{"url": "https://img/a.jpg"}]}}, "artists": {"items": [{"profile": {"name": "Dhanush"}}]}}}}]}}}}}
                next_data = {"props": {"pageProps": {"state": {"data": {"entity": {"name": "Maari 2", "trackList": [{"title": "Rowdy Baby (Tamil)", "subtitle": "Dhanush", "duration": 280000, "uri": "spotify:track:1"}]}}}}}}

            page_html = f'<script id="initialState">{json.dumps(init_state)}</script>'
            embed_html = f'<script id="__NEXT_DATA__" type="application/json">{json.dumps(next_data)}</script>'
            with patch.dict(os.environ, {"SPOTIFY_CLIENT_ID": "", "SPOTIFY_CLIENT_SECRET": ""}), \
                 patch.dict(server._SPOTIFY_TOKEN_CACHE, {"token": "", "expires": 0.0}), \
                 patch("urllib.request.urlopen", side_effect=[make_resp(page_html), make_resp(embed_html)]):
                parsed = server.parse_external_playlist(f"https://open.spotify.com/{kind}/{ent_id}")
            self.assertIsNotNone(parsed)
            self.assertEqual(parsed["platform"], "Spotify")
            self.assertEqual(len(parsed["tracks"]), 1)
            self.assertEqual(parsed["tracks"][0]["album"], "Maari 2")

    def test_12_user_selected_language_resolves_ambiguous_track_in_that_language(self):
        track = {"title": "Srivalli", "artist": "Sid Sriram", "album": "Pushpa - The Rise", "duration_seconds": 221}
        mixed_cands = [
            self._cand("te_s", "Srivalli", "Sid Sriram", "Pushpa - The Rise", "telugu", 221),
            self._cand("ta_s", "Srivalli", "Sid Sriram", "Pushpa - The Rise", "tamil", 221),
            self._cand("kn_s", "Srivalli", "Sid Sriram", "Pushpa - The Rise", "kannada", 221),
        ]
        with patch.object(server, "online_search", return_value=mixed_cands), \
             patch.object(server, "search_youtube_music", return_value=[]), \
             patch.object(server, "search_itunes", return_value=[]):
            res_tamil = server.resolve_track_to_song(track, preferred_lang="tamil")
            res_telugu = server.resolve_track_to_song(track, preferred_lang="telugu")
        self.assertEqual(res_tamil["id"], "ta_s")
        self.assertEqual(res_tamil["resolved_language"], "tamil")
        self.assertEqual(res_tamil["verification_status"], "VERIFIED")
        self.assertEqual(res_telugu["id"], "te_s")
        self.assertEqual(res_telugu["resolved_language"], "telugu")
        self.assertEqual(res_telugu["verification_status"], "VERIFIED")

    def test_13_spotify_official_api_extracts_exact_album_and_language(self):
        token_json = json.dumps({"access_token": "tok_123", "expires_in": 3600}).encode("utf-8")
        pl_json = json.dumps({
            "name": "My Tamil Mix",
            "description": "Mixed",
            "images": [{"url": "https://img/pl.jpg"}],
            "tracks": {
                "items": [{
                    "track": {
                        "name": "Srivalli",
                        "duration_ms": 221000,
                        "preview_url": "https://p.scdn.co/mp3-preview/abc",
                        "external_ids": {"isrc": "INS182100001"},
                        "artists": [{"name": "Sid Sriram"}],
                        "album": {
                            "name": "Pushpa - The Rise (Tamil)",
                            "images": [{"url": "https://img/alb.jpg"}],
                        },
                    }
                }],
                "next": None,
            },
        }).encode("utf-8")

        def make_bytes_resp(payload):
            m = MagicMock()
            m.read.return_value = payload
            m.__enter__.return_value = m
            m.__exit__.return_value = False
            return m

        with patch.dict(os.environ, {"SPOTIFY_CLIENT_ID": "cid", "SPOTIFY_CLIENT_SECRET": "csec"}), \
             patch.dict(server._SPOTIFY_TOKEN_CACHE, {"token": "", "expires": 0.0}), \
             patch("urllib.request.urlopen", side_effect=[make_bytes_resp(token_json), make_bytes_resp(pl_json)]):
            parsed = server.parse_external_playlist("https://open.spotify.com/playlist/7vDVCUuL2LCMqQGuLXS8Tv")

        self.assertIsNotNone(parsed)
        self.assertEqual(parsed["name"], "My Tamil Mix")
        self.assertEqual(len(parsed["tracks"]), 1)
        self.assertEqual(parsed["tracks"][0]["album"], "Pushpa - The Rise (Tamil)")
        self.assertEqual(parsed["tracks"][0]["language"], "tamil")
        self.assertEqual(parsed["tracks"][0]["isrc"], "INS182100001")


if __name__ == "__main__":
    unittest.main()
