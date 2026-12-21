import asyncio
import importlib
import json
import os
import unittest
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch


os.environ.setdefault("API_ID", "1")
os.environ.setdefault("API_HASH", "test")
os.environ.setdefault("BOT_TOKEN", "1:test")
os.environ.setdefault("BIN_CHANNEL", "-1001")
os.environ.setdefault("OWNER_ID", "1")

from main.server.spa_routes import (
    _album_detail_payload,
    _app_download_redirect,
    _budget_home_shelves,
    _compact_hub_card_payload,
    _home_recommendation_shelf,
    _hub_card,
    _home_shelf_limit,
    _related_rows,
    _video_choice_payload,
    _watched_movie_keys_for_keys,
)
from main.utils import media_index
from main.utils.hub_query import HubItem, MovieGroup, SeriesGroup

hub_routes = importlib.import_module("main.server.hub_routes")
spa_routes = importlib.import_module("main.server.spa_routes")
admin_routes = importlib.import_module("main.server.admin_routes")
watchlist_routes = importlib.import_module("main.server.watchlist_routes")


def _video_item(
    message_id: int = 101,
    *,
    secure_hash: str = "hash",
    title: str = "Kalki",
    movie_key: str = "",
    genres: list[str] | None = None,
    **overrides,
) -> HubItem:
    data = {
        "message_id": message_id,
        "secure_hash": secure_hash,
        "title": title,
        "year": 2024,
        "description": "",
        "tags": [],
        "duration": 7200,
        "file_size": 1024,
        "has_thumb": True,
        "quality": "1080p",
        "file_name": f"{title}.mkv",
        "movie_key": movie_key,
        "tmdb_genres": genres or ["Action"],
        "media_kind": "video",
    }
    data.update(overrides)
    return HubItem(**data)


class SpaHubPayloadTest(unittest.TestCase):
    def setUp(self):
        # Tests swap media_index._items directly; derived buckets must not
        # leak across tests (mirrors test_media_index_search's convention).
        media_index._invalidate_search_index()

    def tearDown(self):
        media_index._invalidate_search_index()

    def test_visible_art_recovery_is_scheduled_without_blocking_the_response(self):
        async def verify() -> None:
            recovery = AsyncMock(return_value=0)
            with patch.object(spa_routes, "_recover_visible_tmdb_art", recovery):
                spa_routes._schedule_visible_tmdb_art_recovery([object()])
                recovery.assert_not_awaited()
                await asyncio.sleep(0)
                recovery.assert_awaited_once()

        asyncio.run(verify())

    def test_watchlist_excludes_audio_saved_items(self):
        video = {"item_id": "101", "kind": "video", "title": "Film"}
        audio = {"item_id": "202", "kind": "audio", "title": "Song"}
        album = {"item_id": "album:record", "kind": "album", "title": "Record"}

        async def get_entries(_user_id):
            return [
                {"item_id": "101"},
                {"item_id": "202"},
                {"item_id": "album:record"},
            ]

        async def get_continue(_user_id):
            return {}

        async def get_history(_user_id, *, limit):
            return []

        with patch.object(watchlist_routes.watchlist_store, "get_entries", get_entries), patch.object(
            watchlist_routes, "_resolve_item", side_effect=[video, audio, album]
        ), patch.object(watchlist_routes.cw_store, "get_all", get_continue), patch.object(
            watchlist_routes.wh_store, "get_recent", get_history
        ):
            items = asyncio.run(watchlist_routes._items_for_user(1))

        self.assertEqual(items, [{**video, "cw_pct": None, "watchStatus": "unwatched"}])

    def test_watchlist_resolves_episode_like_id(self):
        ep_low = _video_item(201, secure_hash="ep-low", title="Pilot", series_key="dark",
                             series_title="Dark", season=1, episode=5, quality="480p")
        ep_hd = _video_item(202, secure_hash="ep-hd", title="Pilot", series_key="dark",
                            series_title="Dark", season=1, episode=5, quality="1080p")
        with patch.object(media_index, "episodes_for_series", return_value=[ep_low, ep_hd]):
            resolved = watchlist_routes._resolve_item("episode:dark:S01E05")

        # Both variants resolve under one entry; the watch keys cover every
        # uploaded variant of that one episode.
        self.assertIsNotNone(resolved)
        self.assertEqual(resolved["kind"], "episode")
        self.assertEqual(set(resolved["_watch_keys"]), {"ep-low201", "ep-hd202"})
        # The allowlist accepts the new format and rejects malformed ones.
        self.assertTrue(watchlist_routes._is_valid_iid("episode:dark:S01E05"))
        self.assertTrue(watchlist_routes._is_valid_iid("episode:dark:S01E05-E07"))
        self.assertFalse(watchlist_routes._is_valid_iid("episode:dark:weird"))
        self.assertFalse(watchlist_routes._is_valid_iid("episode::S01E05"))

    def test_watchlist_derives_current_and_completed_states(self):
        series = {
            "item_id": "series:dark",
            "kind": "series",
            "title": "Dark",
            "_watch_keys": ["episode1", "episode2"],
        }
        movie = {
            "item_id": "movie:kalki",
            "kind": "movie",
            "title": "Kalki",
            "_watch_keys": ["movie1"],
        }

        async def get_entries(_user_id):
            return [
                {"item_id": "series:dark"},
                {"item_id": "movie:kalki", "completed_at": "2026-07-28T00:00:00Z"},
            ]

        async def get_continue(_user_id):
            return {"episode1": {"pos": 120, "dur": 240}}

        async def get_history(_user_id, *, limit):
            return [{"cw_key": "episode2"}]

        with patch.object(watchlist_routes.watchlist_store, "get_entries", get_entries), patch.object(
            watchlist_routes, "_resolve_item", side_effect=[series, movie]
        ), patch.object(watchlist_routes.cw_store, "get_all", get_continue), patch.object(
            watchlist_routes.wh_store, "get_recent", get_history
        ):
            items = asyncio.run(watchlist_routes._items_for_user(1))

        self.assertEqual(items[0]["watchStatus"], "watching")
        self.assertEqual(items[0]["cw_pct"], 0.5)
        self.assertEqual(items[0]["watchedCount"], 1)
        self.assertEqual(items[0]["totalCount"], 2)
        self.assertEqual(items[1]["watchStatus"], "watched")
        self.assertIsNone(items[1]["cw_pct"])

    def test_watchlist_marks_a_series_caught_up_not_completed(self):
        series = {
            "item_id": "series:dark",
            "kind": "series",
            "title": "Dark",
            "_watch_keys": ["episode1", "episode2"],
        }

        async def get_entries(_user_id):
            return [{"item_id": "series:dark"}]

        async def get_continue(_user_id):
            return {}

        async def get_history(_user_id, *, limit):
            return [{"cw_key": "episode1"}, {"cw_key": "episode2"}]

        with patch.object(watchlist_routes.watchlist_store, "get_entries", get_entries), patch.object(
            watchlist_routes, "_resolve_item", return_value=series
        ), patch.object(watchlist_routes.cw_store, "get_all", get_continue), patch.object(
            watchlist_routes.wh_store, "get_recent", get_history
        ):
            items = asyncio.run(watchlist_routes._items_for_user(1))

        self.assertEqual(items[0]["watchStatus"], "caught_up")
        self.assertIsNone(items[0]["cw_pct"])

    def test_album_payload_links_each_artist_credit_individually(self):
        track = HubItem(
            message_id=1,
            secure_hash="hash",
            title="Pattampoochi",
            year=2026,
            description="",
            tags=[],
            duration=120,
            file_size=1024,
            has_thumb=False,
            media_kind="audio",
            artist="G. V. Prakash Kumar, Sublahshini",
            album_title="Vishwanath & Sons",
            album_key="vishwanath-sons",
        )
        with patch.object(media_index, "tracks_for_album", return_value=[track]), patch(
            "main.server.spa_routes._related_rows", return_value=[]
        ):
            payload = _album_detail_payload("vishwanath-sons")

        self.assertEqual(payload["artistHref"], "/artist/g-v-prakash-kumar")
        self.assertEqual(payload["artistCredits"], [
            {"name": "G. V. Prakash Kumar", "href": "/artist/g-v-prakash-kumar"},
            {"name": "Sublahshini", "href": "/artist/sublahshini"},
        ])

    def test_episode_navigator_groups_variants_and_marks_current_episode(self):
        previous = dict(media_index._items)
        try:
            current = _video_item(
                101,
                secure_hash="episode-one",
                title="Pilot",
                series_key="example-series",
                series_title="Example Series",
                season=1,
                episode=1,
                episode_title="Pilot",
            )
            alternate = _video_item(
                102,
                secure_hash="episode-one-low",
                title="Pilot",
                series_key="example-series",
                series_title="Example Series",
                season=1,
                episode=1,
                episode_title="Pilot",
                quality="720p",
            )
            next_episode = _video_item(
                103,
                secure_hash="episode-two",
                title="Second episode",
                series_key="example-series",
                series_title="Example Series",
                season=1,
                episode=2,
                episode_title="Second episode",
            )
            next_episode_720 = _video_item(
                104,
                secure_hash="episode-two-low",
                title="Second episode",
                series_key="example-series",
                series_title="Example Series",
                season=1,
                episode=2,
                episode_title="Second episode",
                quality="720p",
            )
            media_index._items.clear()
            media_index._items.update({item.message_id: item for item in (current, alternate, next_episode, next_episode_720)})

            payload = spa_routes._episode_navigator_payload(current)

            self.assertEqual(payload["seriesHref"], "/series/example-series")
            self.assertEqual(payload["currentSeason"], "1")
            self.assertEqual(len(payload["seasons"]), 1)
            entries = payload["seasons"][0]["entries"]
            self.assertEqual([entry["label"] for entry in entries], ["S01E01", "S01E02"])
            self.assertTrue(entries[0]["current"])
            self.assertEqual(entries[1]["playHref"], "/play/episode-two103")
            autoplay_next = media_index.next_episode(alternate)
            self.assertEqual(autoplay_next["url"], "/watch/episode-two-low104")
            # No watch history: nothing is marked watched.
            self.assertFalse(entries[0]["watched"])
            self.assertFalse(entries[1]["watched"])

            # A watch recorded under any variant (canonical or 720p) marks the
            # whole episode row watched in the picker.
            watched = spa_routes._episode_navigator_payload(
                current,
                watched_keys={"episode-two-low104"},
            )
            watched_entries = watched["seasons"][0]["entries"]
            self.assertFalse(watched_entries[0]["watched"])
            self.assertTrue(watched_entries[1]["watched"])
        finally:
            media_index._items.clear()
            media_index._items.update(previous)

    def test_continue_lookup_uses_shared_episode_key_and_selected_variant(self):
        previous = dict(media_index._items)
        try:
            canonical = _video_item(
                101, secure_hash="episode-one", title="Pilot", series_key="example-series",
                series_title="Example Series", season=1, episode=1, file_size=2_000,
            )
            selected = _video_item(
                102, secure_hash="episode-one-low", title="Pilot", series_key="example-series",
                series_title="Example Series", season=1, episode=1, quality="720p", file_size=1_000,
            )
            media_index._items.clear()
            media_index._items.update({101: canonical, 102: selected})

            response = asyncio.run(hub_routes.api_items(SimpleNamespace(query={
                "keys": "episode-one101",
                "variants": "episode-one-low102",
            })))
            payload = json.loads(response.text)

            self.assertEqual(payload[0]["key"], "episode-one101")
            self.assertEqual(payload[0]["canonical_key"], "episode-one101")
            self.assertEqual(payload[0]["variant_key"], "episode-one-low102")
            self.assertEqual(payload[0]["watch_url"], "/watch/episode-one-low102")
        finally:
            media_index._items.clear()
            media_index._items.update(previous)

    def test_continue_lookup_collapses_movie_quality_variants(self):
        previous = dict(media_index._items)
        try:
            movie_a = _video_item(
                105, secure_hash="jersey-low", title="Jersey", movie_key="jersey::2019",
                quality="480p", file_size=1_000,
            )
            movie_b = _video_item(
                107, secure_hash="jersey-hd", title="Jersey", movie_key="jersey::2019",
                quality="720p", file_size=2_000,
            )
            media_index._items.clear()
            media_index._items.update({105: movie_a, 107: movie_b})

            response = asyncio.run(hub_routes.api_items(SimpleNamespace(query={
                "keys": "jersey-hd107,jersey-low105",
                "variants": "jersey-hd107,jersey-low105",
            })))
            payload = json.loads(response.text)

            # Both uploads resolve to the same canonical (earliest) key, so the
            # continue-watching shelf groups the two qualities into one card.
            self.assertEqual([entry["canonical_key"] for entry in payload],
                             ["jersey-low105", "jersey-low105"])
            # The viewer's chosen source is preserved per entry.
            self.assertEqual([entry["variant_key"] for entry in payload],
                             ["jersey-hd107", "jersey-low105"])
        finally:
            media_index._items.clear()
            media_index._items.update(previous)

    def test_watch_payload_shares_resume_key_across_movie_variants(self):
        previous = dict(media_index._items)
        try:
            movie_a = _video_item(
                105, secure_hash="jersey-low", title="Jersey", movie_key="jersey::2019",
                quality="480p", file_size=1_000,
            )
            movie_b = _video_item(
                107, secure_hash="jersey-hd", title="Jersey", movie_key="jersey::2019",
                quality="720p", file_size=2_000,
            )
            media_index._items.clear()
            media_index._items.update({105: movie_a, 107: movie_b})

            with patch.object(spa_routes, "get_user", return_value=None):
                payload_a = spa_routes._video_watch_payload(SimpleNamespace(), movie_a)
                payload_b = spa_routes._video_watch_payload(SimpleNamespace(), movie_b)

            # Either quality of the movie resumes from — and overwrites — one
            # shared continue-watching record keyed by the earliest upload.
            self.assertEqual(payload_a["resumeKey"], "jersey-low105")
            self.assertEqual(payload_b["resumeKey"], "jersey-low105")
            self.assertEqual(payload_b["variantKey"], "jersey-hd107")
        finally:
            media_index._items.clear()
            media_index._items.update(previous)

    def test_watch_payload_shares_resume_key_across_episode_variants(self):
        previous = dict(media_index._items)
        try:
            canonical = _video_item(
                101, secure_hash="episode-one", title="Pilot", series_key="example-series",
                series_title="Example Series", season=1, episode=1, file_size=2_000,
            )
            selected = _video_item(
                102, secure_hash="episode-one-low", title="Pilot", series_key="example-series",
                series_title="Example Series", season=1, episode=1, quality="720p", file_size=1_000,
            )
            media_index._items.clear()
            media_index._items.update({101: canonical, 102: selected})

            with patch.object(spa_routes, "get_user", return_value=None):
                payload = spa_routes._video_watch_payload(SimpleNamespace(), selected)

            self.assertEqual(payload["resumeKey"], "episode-one101")
            self.assertEqual(payload["variantKey"], "episode-one-low102")
        finally:
            media_index._items.clear()
            media_index._items.update(previous)

    def test_app_watch_download_redirects_to_raw_stream(self):
        request = SimpleNamespace(
            rel_url=SimpleNamespace(query={"download": "1"}),
            match_info={"tail": "watch/AgADPSEAAoYXqFU2930"},
        )

        redirect = _app_download_redirect(request)

        self.assertIsNotNone(redirect)
        self.assertEqual(redirect.status, 302)
        self.assertEqual(
            redirect.headers["Location"],
            "/AgADPSEAAoYXqFU2930?download=1",
        )

    def test_app_watch_download_redirect_preserves_query_params(self):
        request = SimpleNamespace(
            rel_url=SimpleNamespace(query={"download": "yes", "vt": "abc"}),
            match_info={"tail": "watch/AgADPSEAAoYXqFU2930"},
        )

        redirect = _app_download_redirect(request)

        self.assertIsNotNone(redirect)
        self.assertIn("/AgADPSEAAoYXqFU2930?", redirect.headers["Location"])
        self.assertIn("download=1", redirect.headers["Location"])
        self.assertIn("vt=abc", redirect.headers["Location"])

    def test_app_download_redirect_ignores_non_watch_paths(self):
        request = SimpleNamespace(
            rel_url=SimpleNamespace(query={"download": "1"}),
            match_info={"tail": "series/castle"},
        )

        self.assertIsNone(_app_download_redirect(request))

    def test_compact_hub_card_keeps_renderer_fields_only(self):
        payload = {
            "type": "movie",
            "itemId": "movie:kalki",
            "messageId": 101,
            "secureHash": "hash",
            "title": "Kalki",
            "subtitle": "1 version",
            "year": 2024,
            "mediaKind": "video",
            "posterUrl": "/thumb/hash101.jpg",
            "thumbUrl": "/thumb/hash101.jpg",
            "backdropUrl": "/api/tmdb-image/w1280/backdrop.jpg",
            "duration": 10800,
            "durationLabel": "3h",
            "fileSize": 1024,
            "fileSizeLabel": "1 KB",
            "quality": "1080p",
            "genres": ["Action"],
            "tags": ["featured"],
            "overview": "A long overview that belongs on detail pages.",
            "tmdbId": 123,
            "tmdbKind": "movie",
            "imdbId": "tt1234567",
            "imdbHref": "https://www.imdb.com/title/tt1234567/",
            "externalRating": {"provider": "TMDB", "value": 8.1, "label": "8.1", "count": 1000},
            "ratingCounts": {"up": 3, "down": 1},
            "artist": "",
            "albumTitle": "",
            "trailerKey": "abc123",
            "href": "/app/movie/kalki",
            "playHref": "/app/watch/hash101",
            "detailsHref": "/app/movie/kalki",
            "streamHref": "/hash101",
            "watchKey": "hash101",
            "eyebrow": "Movie",
            "badge": "1 version",
            "aspect": "poster",
            "variantCount": 1,
            "watched": True,
            "newEpisode": {
                "label": "S01E02",
                "title": "The New One",
                "playHref": "/app/watch/hash102",
                "watchKey": "hash102",
            },
        }

        compact = _compact_hub_card_payload(payload)

        self.assertEqual(compact["title"], "Kalki")
        self.assertEqual(compact["posterUrl"], "/thumb/hash101.jpg")
        self.assertEqual(compact["externalRating"]["label"], "8.1")
        self.assertEqual(compact["ratingCounts"], {"up": 3, "down": 1})
        self.assertEqual(compact["watchKey"], "hash101")
        self.assertEqual(compact["variantCount"], 1)
        self.assertTrue(compact["watched"])
        self.assertEqual(compact["newEpisode"]["label"], "S01E02")
        for unused in (
            "messageId",
            "secureHash",
            "thumbUrl",
            "backdropUrl",
            "duration",
            "fileSize",
            "fileSizeLabel",
            "tags",
            "overview",
            "tmdbId",
            "tmdbKind",
            "imdbId",
            "imdbHref",
            "streamHref",
            "eyebrow",
            "badge",
        ):
            self.assertNotIn(unused, compact)

    def test_hub_card_marks_direct_video_as_watched(self):
        item = _video_item(message_id=101, secure_hash="hash")

        payload = _hub_card(item, watched_keys={"hash101"}, watched_movie_keys=set())

        self.assertTrue(payload["watched"])

    def test_video_choice_payload_marks_detail_variant_as_watched(self):
        item = _video_item(message_id=101, secure_hash="hash")

        payload = _video_choice_payload(item, watched_keys={"hash101"})

        self.assertTrue(payload["watched"])

    def test_hub_card_marks_movie_group_as_watched_without_variant_scan(self):
        variant = _video_item(
            message_id=202,
            secure_hash="moviehash",
            movie_key="kalki::2024",
        )
        group = MovieGroup(
            movie_key="kalki::2024",
            title="Kalki",
            year=2024,
            variant_count=2,
            latest_message_id=202,
            poster_item=variant,
        )

        with patch.object(media_index, "get_item", return_value=variant) as get_item:
            watched_movie_keys = _watched_movie_keys_for_keys({"moviehash202"})

        payload = _hub_card(group, watched_keys={"moviehash202"}, watched_movie_keys=watched_movie_keys)

        get_item.assert_called_once_with(202)
        self.assertEqual(watched_movie_keys, {"kalki::2024"})
        self.assertTrue(payload["watched"])

    def test_like_id_is_the_work_not_the_variant(self):
        movie_a = _video_item(105, secure_hash="low", title="Jersey", movie_key="jersey::2019", quality="480p")
        movie_b = _video_item(107, secure_hash="hd", title="Jersey", movie_key="jersey::2019", quality="720p")
        ep_low = _video_item(201, secure_hash="ep-low", title="Pilot", series_key="dark",
                             series_title="Dark", season=1, episode=5, quality="480p")
        ep_hd = _video_item(202, secure_hash="ep-hd", title="Pilot", series_key="dark",
                            series_title="Dark", season=1, episode=5, quality="1080p")
        ep_next = _video_item(203, secure_hash="ep-next", title="Lies", series_key="dark",
                              series_title="Dark", season=1, episode=6)

        # Both variants of the movie share one like id; both variants of the
        # episode share theirs; a different episode does not.
        self.assertEqual(spa_routes._like_id(movie_a), "movie:jersey::2019")
        self.assertEqual(spa_routes._like_id(movie_b), "movie:jersey::2019")
        self.assertEqual(spa_routes._like_id(ep_low), "episode:dark:S01E05")
        self.assertEqual(spa_routes._like_id(ep_hd), "episode:dark:S01E05")
        self.assertNotEqual(spa_routes._like_id(ep_next), spa_routes._like_id(ep_low))

        # The id rides on every like surface.
        with patch.object(spa_routes, "get_user", return_value=None):
            payload = spa_routes._video_watch_payload(SimpleNamespace(), ep_low)
        self.assertEqual(payload["likeId"], "episode:dark:S01E05")
        self.assertEqual(_video_choice_payload(ep_hd)["likeId"], "episode:dark:S01E05")

    def test_watched_any_variant_marks_siblings_watched(self):
        previous = dict(media_index._items)
        try:
            movie_a = _video_item(105, secure_hash="low", title="Jersey", movie_key="jersey::2019", quality="480p")
            movie_b = _video_item(107, secure_hash="hd", title="Jersey", movie_key="jersey::2019", quality="720p")
            ep_low = _video_item(201, secure_hash="ep-low", title="Pilot", series_key="dark",
                                 series_title="Dark", season=1, episode=5, quality="480p")
            ep_hd = _video_item(202, secure_hash="ep-hd", title="Pilot", series_key="dark",
                                series_title="Dark", season=1, episode=5, quality="1080p")
            other_ep = _video_item(203, secure_hash="ep-next", title="Lies", series_key="dark",
                                   series_title="Dark", season=1, episode=6)
            media_index._items.clear()
            media_index._items.update({105: movie_a, 107: movie_b, 201: ep_low, 202: ep_hd, 203: other_ep})

            expanded = spa_routes._expand_watched_to_variants({"low105", "ep-low201"})

            # Sibling variants of the same movie and of the same episode are
            # watched; a different episode of the same series is not.
            self.assertIn("hd107", expanded)
            self.assertIn("ep-hd202", expanded)
            self.assertNotIn("ep-next203", expanded)
        finally:
            media_index._items.clear()
            media_index._items.update(previous)

    def test_related_rows_preserve_watched_status(self):
        source = _video_item(message_id=300, secure_hash="source", movie_key="source::2024")
        related = _video_item(
            message_id=301,
            secure_hash="related",
            title="Related Movie",
            movie_key="related::2024",
        )
        group = MovieGroup(
            movie_key="related::2024",
            title="Related Movie",
            year=2024,
            variant_count=1,
            latest_message_id=301,
            poster_item=related,
        )

        with patch.object(media_index, "query_grouped", return_value=([group], 1)):
            rows = _related_rows(
                source,
                watched_keys={"related301"},
                watched_movie_keys={"related::2024"},
            )

        self.assertEqual(rows[0]["items"][0]["itemId"], "movie:related::2024")
        self.assertTrue(rows[0]["items"][0]["watched"])

    def test_movie_group_card_prefers_tmdb_poster_over_newer_telegram_thumb(self):
        previous = dict(media_index._items)
        media_index._items.clear()
        try:
            plain_newer = _video_item(
                message_id=302,
                secure_hash="newer",
                title="Kalki",
                movie_key="kalki::2024",
                tmdb_id=None,
                poster_path="",
            )
            enriched_older = _video_item(
                message_id=301,
                secure_hash="older",
                title="Kalki",
                movie_key="kalki::2024",
                tmdb_id=123,
                tmdb_kind="movie",
                poster_path="/tmdb-poster.jpg",
            )
            media_index._items.update({
                plain_newer.message_id: plain_newer,
                enriched_older.message_id: enriched_older,
            })

            cards, total = media_index.query_grouped(view="movies", limit=10)

            self.assertEqual(total, 1)
            self.assertEqual(cards[0].poster_item.message_id, 302)
            self.assertEqual(cards[0].art_item.message_id, 301)
            payload = _hub_card(cards[0])
            self.assertEqual(payload["posterUrl"], "/api/tmdb-image/w342/tmdb-poster.jpg")
            self.assertEqual(payload["watchKey"], "newer302")
        finally:
            media_index._items.clear()
            media_index._items.update(previous)

    def test_series_group_card_prefers_tmdb_poster_over_newer_telegram_thumb(self):
        previous = dict(media_index._items)
        media_index._items.clear()
        try:
            plain_newer = _video_item(
                message_id=402,
                secure_hash="seriesnew",
                title="Castle S01E02",
                series_key="castle",
                series_title="Castle",
                season=1,
                episode=2,
                movie_key="",
                tmdb_id=None,
                poster_path="",
            )
            enriched_older = _video_item(
                message_id=401,
                secure_hash="seriesold",
                title="Castle S01E01",
                series_key="castle",
                series_title="Castle",
                season=1,
                episode=1,
                movie_key="",
                tmdb_id=456,
                tmdb_kind="tv",
                poster_path="/series-poster.jpg",
            )
            media_index._items.update({
                plain_newer.message_id: plain_newer,
                enriched_older.message_id: enriched_older,
            })

            cards, total = media_index.query_grouped(view="series", limit=10)

            self.assertEqual(total, 1)
            self.assertEqual(cards[0].poster_item.message_id, 402)
            self.assertEqual(cards[0].art_item.message_id, 401)
            payload = _hub_card(cards[0])
            self.assertEqual(payload["posterUrl"], "/api/tmdb-image/w342/series-poster.jpg")
            self.assertEqual(payload["watchKey"], "seriesnew402")
        finally:
            media_index._items.clear()
            media_index._items.update(previous)

    def test_new_episode_series_card_highlights_latest_episode(self):
        latest = _video_item(
            message_id=452,
            secure_hash="latest",
            title="Castle S01E02",
            series_key="castle",
            series_title="Castle",
            season=1,
            episode=2,
            episode_title="Nanny McDead",
            movie_key="",
        )
        poster = _video_item(
            message_id=451,
            secure_hash="poster",
            title="Castle S01E01",
            series_key="castle",
            series_title="Castle",
            season=1,
            episode=1,
            movie_key="",
        )
        group = SeriesGroup(
            series_key="castle",
            series_title="Castle",
            episode_count=2,
            season_count=1,
            latest_message_id=452,
            poster_item=poster,
            new_episode_item=latest,
        )

        payload = _hub_card(group)

        self.assertEqual(payload["type"], "series")
        self.assertEqual(payload["href"], "/series/castle")
        self.assertEqual(payload["detailsHref"], "/series/castle")
        self.assertEqual(payload["playHref"], "/play/latest452")
        self.assertEqual(payload["watchKey"], "latest452")
        self.assertEqual(payload["newEpisode"], {
            "label": "S01E02",
            "title": "Nanny McDead",
            "playHref": "/play/latest452",
            "watchKey": "latest452",
        })

    def test_new_episode_payload_falls_back_to_item_title_without_episode_label(self):
        latest = _video_item(
            message_id=462,
            secure_hash="latest",
            title="Castle Latest Upload",
            series_key="castle",
            series_title="Castle",
            season=None,
            episode=None,
            episode_title="",
            movie_key="",
        )
        group = SeriesGroup(
            series_key="castle",
            series_title="Castle",
            episode_count=1,
            season_count=1,
            latest_message_id=462,
            poster_item=latest,
            new_episode_item=latest,
        )

        payload = _hub_card(group)

        self.assertEqual(payload["newEpisode"], {
            "label": "",
            "title": "Castle Latest Upload",
            "playHref": "/play/latest462",
            "watchKey": "latest462",
        })

    def test_new_episode_payload_omits_noisy_title_when_label_is_available(self):
        latest = _video_item(
            message_id=463,
            secure_hash="latest",
            title="Castle.S01E02.1080p.WEB-DL",
            series_key="castle",
            series_title="Castle",
            season=1,
            episode=2,
            episode_title="",
            movie_key="",
        )
        group = SeriesGroup(
            series_key="castle",
            series_title="Castle",
            episode_count=2,
            season_count=1,
            latest_message_id=463,
            poster_item=latest,
            new_episode_item=latest,
        )

        payload = _hub_card(group)

        self.assertEqual(payload["newEpisode"], {
            "label": "S01E02",
            "title": "",
            "playHref": "/play/latest463",
            "watchKey": "latest463",
        })

    def test_new_episode_payload_preserves_clean_raw_title_when_label_is_available(self):
        latest = _video_item(
            message_id=464,
            secure_hash="latest",
            title="Nanny McDead",
            series_key="castle",
            series_title="Castle",
            season=1,
            episode=2,
            episode_title="",
            movie_key="",
        )
        group = SeriesGroup(
            series_key="castle",
            series_title="Castle",
            episode_count=2,
            season_count=1,
            latest_message_id=464,
            poster_item=latest,
            new_episode_item=latest,
        )

        payload = _hub_card(group)

        self.assertEqual(payload["newEpisode"], {
            "label": "S01E02",
            "title": "Nanny McDead",
            "playHref": "/play/latest464",
            "watchKey": "latest464",
        })

    def test_new_episode_series_card_uses_episode_rating(self):
        latest = _video_item(
            message_id=465,
            secure_hash="latest",
            title="Castle S01E02",
            series_key="castle",
            series_title="Castle",
            season=1,
            episode=2,
            episode_title="Nanny McDead",
            movie_key="",
            tmdb_id=1419,
            tmdb_kind="tv",
            tmdb_vote_average=8.5,
            tmdb_vote_count=2000,
            episode_tmdb_vote_average=7.2,
            episode_tmdb_vote_count=42,
            episode_tmdb_vote_checked_at=1.0,
        )
        group = SeriesGroup(
            series_key="castle",
            series_title="Castle",
            episode_count=2,
            season_count=1,
            latest_message_id=465,
            poster_item=latest,
            new_episode_item=latest,
        )

        payload = _hub_card(group)

        self.assertEqual(payload["externalRating"], {
            "provider": "TMDB",
            "value": 7.2,
            "label": "7.2",
            "count": 42,
        })

    def test_new_episode_series_card_does_not_fall_back_to_series_rating(self):
        latest = _video_item(
            message_id=466,
            secure_hash="latest",
            title="Castle S01E02",
            series_key="castle",
            series_title="Castle",
            season=1,
            episode=2,
            movie_key="",
            tmdb_vote_average=8.5,
            tmdb_vote_count=2000,
            episode_tmdb_vote_average=0.0,
            episode_tmdb_vote_count=0,
        )
        group = SeriesGroup(
            series_key="castle",
            series_title="Castle",
            episode_count=2,
            season_count=1,
            latest_message_id=466,
            poster_item=latest,
            new_episode_item=latest,
        )

        payload = _hub_card(group)

        self.assertNotIn("externalRating", payload)

    def test_new_episode_series_card_uses_latest_episode_rating_counts(self):
        poster = _video_item(
            message_id=467,
            secure_hash="poster",
            title="Castle S01E01",
            series_key="castle",
            series_title="Castle",
            season=1,
            episode=1,
            movie_key="",
        )
        latest = _video_item(
            message_id=468,
            secure_hash="latest",
            title="Castle S01E02",
            series_key="castle",
            series_title="Castle",
            season=1,
            episode=2,
            movie_key="",
        )
        group = SeriesGroup(
            series_key="castle",
            series_title="Castle",
            episode_count=2,
            season_count=1,
            latest_message_id=468,
            poster_item=poster,
            new_episode_item=latest,
        )

        payload = _hub_card(
            group,
            rating_counts={
                poster.message_id: {"up": 9, "down": 0},
                latest.message_id: {"up": 2, "down": 1},
            },
        )

        self.assertEqual(payload["ratingCounts"], {"up": 2, "down": 1})

    def test_clear_tmdb_fields_clears_episode_rating(self):
        item = _video_item(
            message_id=469,
            secure_hash="latest",
            title="Castle S01E02",
            series_key="castle",
            series_title="Castle",
            season=1,
            episode=2,
            movie_key="",
            tmdb_id=1419,
            tmdb_kind="tv",
            tmdb_vote_average=8.5,
            tmdb_vote_count=2000,
            episode_tmdb_vote_average=7.2,
            episode_tmdb_vote_count=42,
            episode_tmdb_vote_checked_at=1.0,
        )
        group = SeriesGroup(
            series_key="castle",
            series_title="Castle",
            episode_count=2,
            season_count=1,
            latest_message_id=469,
            poster_item=item,
            new_episode_item=item,
        )

        admin_routes._clear_tmdb_fields(item)
        payload = _hub_card(group)

        self.assertIsNone(item.tmdb_id)
        self.assertEqual(item.tmdb_vote_average, 0.0)
        self.assertEqual(item.tmdb_vote_count, 0)
        self.assertEqual(item.tmdb_vote_checked_at, 0.0)
        self.assertEqual(item.episode_tmdb_vote_average, 0.0)
        self.assertEqual(item.episode_tmdb_vote_count, 0)
        self.assertEqual(item.episode_tmdb_vote_checked_at, 0.0)
        self.assertNotIn("externalRating", payload)

    def test_stale_tmdb_rating_is_not_rendered_without_tmdb_id(self):
        item = _video_item(
            message_id=470,
            secure_hash="stale",
            title="Stale Rating",
            tmdb_id=None,
            tmdb_kind="",
            tmdb_vote_average=9.1,
            tmdb_vote_count=100,
        )

        payload = _hub_card(item)

        self.assertIsNone(payload["externalRating"])

    def test_classic_series_card_renders_new_episode_highlight(self):
        latest = _video_item(
            message_id=472,
            secure_hash="latest",
            title="Castle S01E02",
            series_key="castle",
            series_title="Castle",
            season=1,
            episode=2,
            episode_title="Nanny McDead",
            movie_key="",
        )
        group = SeriesGroup(
            series_key="castle",
            series_title="Castle",
            episode_count=2,
            season_count=1,
            latest_message_id=472,
            poster_item=latest,
            new_episode_item=latest,
        )

        html = asyncio.run(hub_routes._env.get_template("_card.html").render_async(item=group))

        self.assertIn("/series/castle", html)
        self.assertIn("New", html)
        self.assertIn("S01E02", html)
        self.assertIn("Nanny McDead", html)

    def test_classic_series_card_omits_noisy_fallback_when_episode_label_exists(self):
        latest = _video_item(
            message_id=473,
            secure_hash="latest",
            title="Castle.S01E02.1080p.WEB-DL",
            series_key="castle",
            series_title="Castle",
            season=1,
            episode=2,
            episode_title="",
            movie_key="",
        )
        group = SeriesGroup(
            series_key="castle",
            series_title="Castle",
            episode_count=2,
            season_count=1,
            latest_message_id=473,
            poster_item=latest,
            new_episode_item=latest,
        )

        html = asyncio.run(hub_routes._env.get_template("_card.html").render_async(item=group))

        self.assertIn("S01E02", html)
        self.assertNotIn("Castle.S01E02.1080p.WEB-DL", html)

    def test_classic_series_card_preserves_clean_raw_title_when_episode_label_exists(self):
        latest = _video_item(
            message_id=474,
            secure_hash="latest",
            title="Nanny McDead",
            series_key="castle",
            series_title="Castle",
            season=1,
            episode=2,
            episode_title="",
            movie_key="",
        )
        group = SeriesGroup(
            series_key="castle",
            series_title="Castle",
            episode_count=2,
            season_count=1,
            latest_message_id=474,
            poster_item=latest,
            new_episode_item=latest,
        )

        html = asyncio.run(hub_routes._env.get_template("_card.html").render_async(item=group))

        self.assertIn("S01E02", html)
        self.assertIn("Nanny McDead", html)

    def test_raw_movie_card_prefers_tmdb_poster_from_group_sibling(self):
        previous = dict(media_index._items)
        media_index._items.clear()
        try:
            plain_newer = _video_item(
                message_id=502,
                secure_hash="newmovie",
                title="Kalki",
                movie_key="kalki::2024",
                tmdb_id=None,
                poster_path="",
            )
            enriched_older = _video_item(
                message_id=501,
                secure_hash="oldmovie",
                title="Kalki",
                movie_key="kalki::2024",
                tmdb_id=123,
                tmdb_kind="movie",
                poster_path="/tmdb-movie.jpg",
            )
            media_index._items.update({
                plain_newer.message_id: plain_newer,
                enriched_older.message_id: enriched_older,
            })

            payload = _hub_card(plain_newer)

            self.assertEqual(payload["posterUrl"], "/api/tmdb-image/w342/tmdb-movie.jpg")
            self.assertEqual(payload["watchKey"], "newmovie502")
            self.assertEqual(media_index.poster_path_for_item(plain_newer, cache={}), "/tmdb-movie.jpg")
        finally:
            media_index._items.clear()
            media_index._items.update(previous)

    def test_raw_series_episode_card_prefers_tmdb_poster_from_group_sibling(self):
        previous = dict(media_index._items)
        media_index._items.clear()
        try:
            plain_newer = _video_item(
                message_id=602,
                secure_hash="newep",
                title="Castle S01E02",
                series_key="castle",
                series_title="Castle",
                season=1,
                episode=2,
                movie_key="",
                tmdb_id=None,
                poster_path="",
            )
            enriched_older = _video_item(
                message_id=601,
                secure_hash="oldep",
                title="Castle S01E01",
                series_key="castle",
                series_title="Castle",
                season=1,
                episode=1,
                movie_key="",
                tmdb_id=456,
                tmdb_kind="tv",
                poster_path="/tmdb-series.jpg",
            )
            media_index._items.update({
                plain_newer.message_id: plain_newer,
                enriched_older.message_id: enriched_older,
            })

            payload = _hub_card(plain_newer)

            self.assertEqual(payload["posterUrl"], "/api/tmdb-image/w342/tmdb-series.jpg")
            self.assertEqual(payload["watchKey"], "newep602")
            self.assertEqual(media_index.poster_path_for_item(plain_newer, cache={}), "/tmdb-series.jpg")
        finally:
            media_index._items.clear()
            media_index._items.update(previous)

    def test_new_episodes_shelf_collapses_multiple_episodes_per_series(self):
        previous = dict(media_index._items)
        media_index._items.clear()
        try:
            castle_old = _video_item(
                message_id=701,
                secure_hash="castleold",
                title="Castle S01E01",
                series_key="castle",
                series_title="Castle",
                season=1,
                episode=1,
                movie_key="",
            )
            office = _video_item(
                message_id=702,
                secure_hash="office",
                title="The Office S01E01",
                series_key="the-office",
                series_title="The Office",
                season=1,
                episode=1,
                movie_key="",
            )
            lost = _video_item(
                message_id=703,
                secure_hash="lost",
                title="Lost S01E01",
                series_key="lost",
                series_title="Lost",
                season=1,
                episode=1,
                movie_key="",
            )
            castle_latest = _video_item(
                message_id=704,
                secure_hash="castlelatest",
                title="Castle S01E02",
                series_key="castle",
                series_title="Castle",
                season=1,
                episode=2,
                episode_title="Nanny McDead",
                movie_key="",
            )
            media_index._items.update({
                item.message_id: item
                for item in (castle_old, office, lost, castle_latest)
            })

            new_shelf = next(shelf for shelf in media_index.shelves(per_shelf=10) if shelf["name"] == "New episodes")

            self.assertEqual(new_shelf["total"], 3)
            self.assertEqual([item.series_key for item in new_shelf["items"]], ["castle", "lost", "the-office"])
            self.assertEqual([item.new_episode_item.message_id for item in new_shelf["items"]], [704, 703, 702])
        finally:
            media_index._items.clear()
            media_index._items.update(previous)

    def test_new_episodes_shelf_surfaces_single_updated_series(self):
        previous = dict(media_index._items)
        media_index._items.clear()
        try:
            episodes = [
                _video_item(
                    message_id=801 + idx,
                    secure_hash=f"castle{idx}",
                    title=f"Castle S01E0{idx + 1}",
                    series_key="castle",
                    series_title="Castle",
                    season=1,
                    episode=idx + 1,
                    movie_key="",
                )
                for idx in range(3)
            ]
            media_index._items.update({item.message_id: item for item in episodes})

            new_shelf = next(shelf for shelf in media_index.shelves(per_shelf=10) if shelf["name"] == "New episodes")

            self.assertEqual(new_shelf["total"], 1)
            self.assertEqual([item.series_key for item in new_shelf["items"]], ["castle"])
            self.assertEqual(new_shelf["items"][0].new_episode_item.message_id, 803)
        finally:
            media_index._items.clear()
            media_index._items.update(previous)

    def test_home_shelf_budget_keeps_high_signal_rows(self):
        shelves = [
            {"name": "Recently added", "items": [1]},
            {"name": "Series", "items": [1]},
            {"name": "Recently added movies", "items": [1]},
            {"name": "Hidden gems", "items": [1]},
            {"name": "Action", "items": [1]},
            {"name": "Drama", "items": [1]},
            {"name": "Music", "items": [1]},
            {"name": "Recommended for you", "items": [1]},
            {"name": "Because you like Mystery", "items": [1]},
            {"name": "Trending", "items": [1]},
            {"name": "Most Played", "items": [1]},
            {"name": "New episodes", "items": [1]},
        ]

        budgeted = _budget_home_shelves(shelves, limit=7)

        self.assertEqual(
            [shelf["name"] for shelf in budgeted],
            [
                "Recommended for you",
                "Because you like Mystery",
                "Recently added",
                "New episodes",
                "Trending",
                "Most Played",
                "Music",
            ],
        )

    def test_home_shelf_budget_uses_fallback_rows_when_priority_rows_are_missing(self):
        shelves = [
            {"name": "Action", "items": [1]},
            {"name": "Drama", "items": [1]},
            {"name": "Hidden gems", "items": [1]},
            {"name": "Series", "items": [1]},
            {"name": "Music", "items": []},
        ]

        budgeted = _budget_home_shelves(shelves, limit=3)

        self.assertEqual(
            [shelf["name"] for shelf in budgeted],
            ["Series", "Hidden gems", "Action"],
        )

    def test_home_shelf_limit_reads_env_with_bounds(self):
        with patch.dict(os.environ, {"HUB_HOME_SHELVES": "10"}):
            self.assertEqual(_home_shelf_limit(), 10)
        with patch.dict(os.environ, {"HUB_HOME_SHELVES": "99"}):
            self.assertEqual(_home_shelf_limit(), 12)
        with patch.dict(os.environ, {"HUB_HOME_SHELVES": "bad"}):
            self.assertEqual(_home_shelf_limit(), 7)


class HomeRecommendationShelfTest(unittest.IsolatedAsyncioTestCase):
    async def test_reuses_one_profile_for_rows_and_card_reasons(self):
        profile = {"seed_genres": {"Drama": 4.0}}
        dismissed = {(10, "movie")}
        rec_items = [object()]
        personal_shelves = [{"name": "Because you like Drama", "items": [object()]}]

        with (
            patch.object(
                spa_routes.rec_engine,
                "_collect_signal_profile",
                new=AsyncMock(return_value=profile),
            ) as collect_profile,
            patch.object(
                spa_routes.rec_engine.dismissed_store,
                "get_dismissed_ids",
                new=AsyncMock(return_value=dismissed),
            ) as get_dismissed,
            patch.object(
                spa_routes.rec_engine,
                "get_recommendations",
                new=AsyncMock(return_value=rec_items),
            ) as get_recommendations,
            patch.object(
                spa_routes.rec_engine,
                "get_personal_shelves",
                new=AsyncMock(return_value=personal_shelves),
            ) as get_personal_shelves,
            patch.object(
                spa_routes.rec_engine,
                "get_recommendation_reasons",
                new=AsyncMock(return_value=["Because you like Drama"]),
            ) as get_reasons,
        ):
            result = await _home_recommendation_shelf(7)

        self.assertEqual(result, (rec_items, personal_shelves, ["Because you like Drama"]))
        collect_profile.assert_awaited_once_with(7)
        get_dismissed.assert_awaited_once_with(7)
        get_recommendations.assert_awaited_once_with(7, profile=profile, dismissed=dismissed)
        get_personal_shelves.assert_awaited_once_with(7, profile=profile, dismissed=dismissed)
        get_reasons.assert_awaited_once_with(7, rec_items, profile=profile)


if __name__ == "__main__":
    unittest.main()
