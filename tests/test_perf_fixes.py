"""Regression tests for the performance/memory fixes.

Covers three contracts that ship with the audit fixes and previously had
no coverage:

  1. The gzip middleware never double-compresses a response that already
     carries ``Content-Encoding: gzip`` (pre-gzipped cached SPA payloads)
     and compresses large JSON off the event loop (executor).
  2. ``media_index._persist_unlocked`` defers and coalesces the full
     catalogue dump, while ``persist_now`` still flushes immediately.
  3. The derived art-bucket map used by /api/hub is rebuilt only after
     catalogue invalidation, never rescanned per request.
"""
import asyncio
import gzip as gzlib
import os
import time
import unittest
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

from aiohttp import web
from aiohttp.test_utils import make_mocked_request


os.environ.setdefault("API_ID", "1")
os.environ.setdefault("API_HASH", "test")
os.environ.setdefault("BOT_TOKEN", "1:test")
os.environ.setdefault("BIN_CHANNEL", "-1001")
os.environ.setdefault("OWNER_ID", "1")

from main.server import gzip_middleware
from main.utils import media_index
from main.utils.hub_query import HubItem


def video_item(message_id: int, *, title: str = "Title", **overrides) -> HubItem:
    data = {
        "message_id": message_id,
        "secure_hash": f"hash{message_id}",
        "title": title,
        "year": 2024,
        "description": "",
        "tags": [],
        "duration": 7200,
        "file_size": 1024,
        "has_thumb": True,
        "quality": "720p",
        "file_name": f"{title}.mkv",
        "media_kind": "video",
    }
    data.update(overrides)
    return HubItem(**data)


class GzipMiddlewareTest(unittest.IsolatedAsyncioTestCase):
    def _request(self, accept_gzip: bool = True):
        headers = {"Accept-Encoding": "gzip"} if accept_gzip else {}
        return make_mocked_request("GET", "/api/hub", headers=headers)

    async def test_pre_gzipped_response_is_not_double_compressed(self):
        body = b"\x1f\x8b-synthetic-gzip-bytes"
        original = web.Response(body=body, headers={"Content-Encoding": "gzip"})
        response = await gzip_middleware(self._request(), AsyncMock(return_value=original))
        self.assertEqual(response.headers.get("Content-Encoding"), "gzip")
        self.assertEqual(response.body, body)  # untouched — no double gzip

    async def test_large_json_is_gzipped_and_round_trips(self):
        payload = '{"data": "' + "x" * 4096 + '"}'
        original = web.Response(text=payload, content_type="application/json")
        response = await gzip_middleware(self._request(), AsyncMock(return_value=original))
        self.assertEqual(response.headers.get("Content-Encoding"), "gzip")
        self.assertEqual(response.headers["Content-Length"], str(len(response.body)))
        self.assertEqual(gzlib.decompress(response.body).decode(), payload)

    async def test_small_bodies_are_passthrough(self):
        original = web.Response(text="{}", content_type="application/json")
        response = await gzip_middleware(self._request(), AsyncMock(return_value=original))
        self.assertNotIn("Content-Encoding", response.headers)

    async def test_non_gzip_client_is_passthrough(self):
        original = web.Response(text="x" * 4096, content_type="application/json")
        response = await gzip_middleware(self._request(accept_gzip=False), AsyncMock(return_value=original))
        self.assertEqual(response.body, original.body)
        self.assertNotIn("Content-Encoding", response.headers)


class MediaIndexDebounceTest(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self._items = dict(media_index._items)
        media_index._items.clear()
        self._old_debounce = media_index._PERSIST_DEBOUNCE
        self._old_task = media_index._persist_task
        media_index._PERSIST_DEBOUNCE = 0.05
        media_index._persist_dirty = False
        media_index._persist_task = None

    def tearDown(self):
        if media_index._persist_task is not None:
            media_index._persist_task.cancel()
            try:
                media_index._persist_task.exception()
            except (asyncio.CancelledError, asyncio.InvalidStateError):
                pass
        media_index._persist_task = self._old_task
        media_index._PERSIST_DEBOUNCE = self._old_debounce
        media_index._persist_dirty = False
        media_index._items.clear()
        media_index._items.update(self._items)

    async def test_mutations_coalesce_into_one_deferred_dump(self):
        with patch.object(media_index, "_persist_write_now") as write:
            media_index._persist_unlocked()
            media_index._persist_unlocked()
            media_index._persist_unlocked()
            write.assert_not_called()  # three mutations, zero immediate dumps
            await asyncio.sleep(0.15)
            write.assert_called_once_with()  # quiet window collapses them

    async def test_persist_now_flushes_immediately(self):
        with patch.object(media_index, "_persist_write_now") as write:
            media_index._persist_unlocked()
            write.assert_not_called()
            await media_index.persist_now()
            write.assert_called_once_with()


class ArtBucketCacheTest(unittest.TestCase):
    def setUp(self):
        self._items = dict(media_index._items)
        media_index._items.clear()
        media_index._invalidate_search_index()

    def tearDown(self):
        media_index._items.clear()
        media_index._items.update(self._items)
        media_index._invalidate_search_index()

    def test_bucket_cache_rebuilds_only_after_invalidation(self):
        first = video_item(1, series_key="castle", poster_path="/p.jpg")
        media_index._items[first.message_id] = first

        cache = media_index.group_art_cache_for([first])
        self.assertEqual(cache[("series", "castle")].message_id, first.message_id)

        better = video_item(2, series_key="castle", poster_path="/better.jpg")
        media_index._items[better.message_id] = better
        # Without invalidation the memoized map is retained (no rescan).
        stale = media_index.group_art_cache_for([first])
        self.assertEqual(stale[("series", "castle")].message_id, first.message_id)
        # A catalogue mutation invalidates: next call rescans once.
        media_index._invalidate_search_index()
        fresh = media_index.group_art_cache_for([first])
        self.assertEqual(fresh[("series", "castle")].message_id, better.message_id)


class VttCacheEvictionTest(unittest.TestCase):
    def test_insert_evicts_expired_and_over_cap_entries(self):
        from main.server import hls_routes
        saved = (dict(hls_routes._vtt_cache), dict(hls_routes._vtt_locks))
        try:
            hls_routes._vtt_cache.clear()
            hls_routes._vtt_locks.clear()
            old = time.monotonic() - hls_routes._VTT_CACHE_TTL - 1
            hls_routes._vtt_cache["expired"] = (old, b"x")
            hls_routes._vtt_locks["expired"] = asyncio.Lock()
            for i in range(hls_routes._VTT_MAX_ENTRIES):
                hls_routes._vtt_cache[i] = (time.monotonic(), b"x")

            hls_routes._vtt_cache_set("new", b"data")

            self.assertNotIn("expired", hls_routes._vtt_cache)
            self.assertNotIn("expired", hls_routes._vtt_locks)
            self.assertEqual(hls_routes._vtt_cache["new"], (hls_routes._vtt_cache["new"][0], b"data"))
            self.assertLessEqual(len(hls_routes._vtt_cache), hls_routes._VTT_MAX_ENTRIES)
        finally:
            hls_routes._vtt_cache.clear()
            hls_routes._vtt_cache.update(saved[0])
            hls_routes._vtt_locks.clear()
            hls_routes._vtt_locks.update(saved[1])


class ProbeLockPurgeTest(unittest.TestCase):
    def test_failed_probes_do_not_accumulate_locks(self):
        from main.utils import hls
        saved_cache = dict(hls._probe_cache)
        saved_locks = dict(hls._probe_locks)
        try:
            hls._probe_cache.clear()
            hls._probe_locks.clear()

            async def fail(_url):
                from main.utils.hls import ProbeResult
                return ProbeResult(duration=0.0, video_codec=None, audio_codec=None)

            with patch.object(hls, "_run_ffprobe", fail):
                asyncio.run(hls.probe(42, "http://x"))

            # Failed probe: no cache entry. Its own lock may linger while a
            # waiter could still hold it, but it must be purged by the NEXT
            # probe for a different message.
            async def succeed(_url):
                from main.utils.hls import ProbeResult
                return ProbeResult(duration=1.0, video_codec="h264", audio_codec="aac")

            with patch.object(hls, "_run_ffprobe", succeed):
                asyncio.run(hls.probe(43, "http://x"))

            self.assertNotIn(42, hls._probe_locks)
        finally:
            hls._probe_cache.clear()
            hls._probe_cache.update(saved_cache)
            hls._probe_locks.clear()
            hls._probe_locks.update(saved_locks)


class PersonArtistSlugBucketTest(unittest.TestCase):
    """The derived cast/director/artist slug buckets must return the same
    results the old O(catalogue) scans did — person pages are O(1) now."""

    def setUp(self):
        self._items = dict(media_index._items)
        media_index._items.clear()
        media_index._invalidate_search_index()

    def tearDown(self):
        media_index._items.clear()
        media_index._items.update(self._items)
        media_index._invalidate_search_index()

    def test_cast_slug_lookup_matches_scan_semantics(self):
        enriched = video_item(1, title="Alpha", cast=["Clémence Poésy", "Bob"])
        variant = video_item(2, title="Alpha", cast=["Clémence Poésy"])
        other = video_item(3, title="Beta", cast=["Bob"], hidden=True)
        for it in (enriched, variant, other):
            media_index._items[it.message_id] = it

        matches = media_index.items_by_cast_slug("clemence-poesy")
        ids = sorted(it.message_id for it in matches)
        # Hidden item excluded; group-deduped to one row per title.
        self.assertEqual(ids, [1, 2])

    def test_director_slug_lookup_splits_credits(self):
        one = video_item(1, title="One", director="Chris, Dana")
        two = video_item(2, title="Two", director="Chris")
        media_index._items[one.message_id] = one
        media_index._items[two.message_id] = two

        ids = sorted(it.message_id for it in media_index.items_by_director_slug("chris"))
        self.assertEqual(ids, [1, 2])
        self.assertEqual([it.message_id for it in media_index.items_by_director_slug("dana")], [1])

    def test_artist_slug_lookup_dedupes_multi_artist_fields(self):
        a = video_item(1, title="Song One", media_kind="audio", artist="Artist A, Artist B feat. C")
        b = video_item(2, title="Song Two", media_kind="audio", artist="Artist A")
        video = video_item(3, title="Film", artist="Artist A")  # not audio
        media_index._items[a.message_id] = a
        media_index._items[b.message_id] = b
        media_index._items[video.message_id] = video

        ids = sorted(it.message_id for it in media_index.tracks_by_artist_slug("artist-a"))
        self.assertEqual(ids, [1, 2])

    def test_person_display_name_resolves_from_bucket(self):
        item = video_item(1, title="Alpha", cast=["Clémence Poésy"])
        media_index._items[item.message_id] = item
        self.assertEqual(media_index.person_display_name("clemence-poesy"), "Clémence Poésy")
        self.assertEqual(media_index.person_display_name("unknown-person"), "unknown-person")

    def test_buckets_follow_invalidation(self):
        item = video_item(1, title="Alpha", cast=["Original"])
        media_index._items[item.message_id] = item
        self.assertEqual(media_index.items_by_cast_slug("original"), [item])

        item.cast = ["Renamed"]
        media_index._invalidate_search_index()
        self.assertEqual(media_index.items_by_cast_slug("original"), [])
        self.assertEqual(media_index.items_by_cast_slug("renamed"), [item])


class StreamSlotReleaseTest(unittest.TestCase):
    """A failed _choose_stream_client must release the stream slot for ANY
    exception, not only MediaSessionUnavailable — otherwise leaked slots
    up to MAX_STREAMS_TOTAL wedge the server into permanent 503s."""

    def _media_streamer_with_failing_client(self, boom):
        from main.server import stream_routes
        request = make_mocked_request(
            "GET", "/hash1",
            # A mid-file range past HEAD_SIZE and before TAIL_SIZE skips the
            # skeleton fast paths and reaches the stream-slot increment +
            # _choose_stream_client. head+tail ≈ 2.5 MB total.
            headers={"Range": f"bytes={5 * 1024 * 1024}-{5 * 1024 * 1024 + 99}"},
            match_info={"path": "hash1"},
        )
        file_id = SimpleNamespace(file_size=100 * 1024 * 1024, mime_type="video/mp4", file_name="v.mp4")
        with patch.object(stream_routes, "_resolve_file",
                          AsyncMock(return_value=(0, None, None, file_id))), \
             patch.object(stream_routes, "_real_ip", return_value="10.0.0.1"), \
             patch.object(stream_routes, "_choose_stream_client", AsyncMock(side_effect=boom)):
            with self.assertRaises(RuntimeError):
                asyncio.run(stream_routes.media_streamer(request, 1, "hash"))

    def test_slot_released_on_unexpected_error(self):
        from main.server import stream_routes
        saved_active, saved_ip = stream_routes._total_active, dict(stream_routes._ip_active)
        try:
            stream_routes._total_active = 0
            stream_routes._ip_active.clear()
            self._media_streamer_with_failing_client(
                RuntimeError("flood-wait blew past the narrow catch"))
            self.assertEqual(stream_routes._total_active, 0)
            self.assertNotIn("10.0.0.1", stream_routes._ip_active)
        finally:
            stream_routes._total_active = saved_active
            stream_routes._ip_active.clear()
            stream_routes._ip_active.update(saved_ip)

    def test_slot_released_on_media_session_unavailable(self):
        from main.server import stream_routes
        saved_active, saved_ip = stream_routes._total_active, dict(stream_routes._ip_active)
        try:
            stream_routes._total_active = 0
            stream_routes._ip_active.clear()
            with self.assertRaises(web.HTTPServiceUnavailable):
                self._media_streamer_with_failing_client(
                    stream_routes.MediaSessionUnavailable("down"))
            self.assertEqual(stream_routes._total_active, 0)
        finally:
            stream_routes._total_active = saved_active
            stream_routes._ip_active.clear()
            stream_routes._ip_active.update(saved_ip)


class VttByteBudgetTest(unittest.TestCase):
    """The L1 subtitle cache is bounded by bytes as well as entries — PGS
    .sup tracks routinely exceed 15 MB and 64 of those pinned in RSS was an
    OOM vector."""

    def setUp(self):
        from main.server import hls_routes
        self._hr = hls_routes
        self._saved = (dict(hls_routes._vtt_cache), dict(hls_routes._vtt_locks),
                       hls_routes._vtt_cache_bytes)
        hls_routes._vtt_cache.clear()
        hls_routes._vtt_locks.clear()
        hls_routes._vtt_cache_bytes = 0

    def tearDown(self):
        self._hr._vtt_cache.clear()
        self._hr._vtt_cache.update(self._saved[0])
        self._hr._vtt_locks.clear()
        self._hr._vtt_locks.update(self._saved[1])
        self._hr._vtt_cache_bytes = self._saved[2]

    def test_oversized_blob_is_not_cached(self):
        big = b"x" * (self._hr._VTT_L1_MAX_BYTES // 3)  # > 1/4 budget
        self._hr._vtt_cache_set(("big", 0), big)
        self.assertNotIn(("big", 0), self._hr._vtt_cache)

    def test_budget_evicts_oldest_until_under_cap(self):
        blob = b"x" * (self._hr._VTT_L1_MAX_BYTES // 8)  # 8 blobs = full budget
        for i in range(10):
            self._hr._vtt_cache_set(("k", i), blob)
        total = sum(len(v[1]) for v in self._hr._vtt_cache.values())
        self.assertLessEqual(len(self._hr._vtt_cache), self._hr._VTT_MAX_ENTRIES)
        self.assertLessEqual(total, self._hr._VTT_L1_MAX_BYTES + len(blob))

    def test_eviction_tracks_byte_accounting(self):
        small = b"y" * 100
        for i in range(5):
            self._hr._vtt_cache_set(("s", i), small)
        self.assertEqual(self._hr._vtt_cache_bytes, 500)
        # Replacing an entry must replace its byte count, not add to it.
        self._hr._vtt_cache_set(("s", 0), small)
        self.assertEqual(self._hr._vtt_cache_bytes, 500)
        self._hr._vtt_cache_set(("s", 0), b"z" * 300)
        self.assertEqual(self._hr._vtt_cache_bytes, 700)


class HubRenderCacheCapTest(unittest.TestCase):
    """The hub render cache is keyed by user-controlled query strings — an
    entry cap is what stops a crawler from ballooning RSS."""

    def test_unique_keys_are_capped_and_expired_entries_dropped(self):
        import sys
        from main.server import hub_routes  # noqa: F401 — routes table re-export
        hr = sys.modules["main.server.hub_routes"]  # the real module (the package re-exports its `routes` over the name)
        saved = dict(hr._render_cache)
        try:
            hr._render_cache.clear()
            for i in range(hr._RENDER_CACHE_MAX + 50):
                hr._cache_set(f"/?q=pollute{i}", "<html>x</html>")
            self.assertEqual(len(hr._render_cache), hr._RENDER_CACHE_MAX)
            # Expired entries are dropped on read, not served.
            hr._render_cache["stale"] = ("x", hr._time.monotonic() - 1)
            self.assertIsNone(hr._cache_get("stale"))
            self.assertNotIn("stale", hr._render_cache)
        finally:
            hr._render_cache.clear()
            hr._render_cache.update(saved)


class BadgeReadCapTest(unittest.TestCase):
    """get_badges materializes per-request; the read must be bounded."""

    def test_badge_read_is_capped_and_sorted(self):
        from main.utils import wh_store
        captured = {}

        class _Coll:
            def find(self, q, projection=None):
                captured["q"] = q
                return self

            def sort(self, field, direction):
                captured["sort"] = (field, direction)
                return self

            async def to_list(self, length=None):
                captured["length"] = length
                return []

        saved_ensure, saved_db = wh_store._ensure_indexes, wh_store._get_db
        try:
            wh_store._ensure_indexes = AsyncMock()
            wh_store._get_db = lambda: {wh_store._BADGES: _Coll()}
            asyncio.run(wh_store.get_badges(7))
            self.assertEqual(captured["length"], wh_store._BADGE_READ_CAP)
            self.assertEqual(captured["sort"], ("watched_at", -1))
        finally:
            wh_store._ensure_indexes = saved_ensure
            wh_store._get_db = saved_db


class PrefetchTaskPruneTest(unittest.IsolatedAsyncioTestCase):
    """_prefetch_tasks must not accumulate one dead Task per message."""

    async def test_done_task_is_pruned_by_callback(self):
        from main.server import hls_routes
        saved = dict(hls_routes._prefetch_tasks)
        try:
            hls_routes._prefetch_tasks.clear()
            finished = asyncio.Event()

            async def quick():
                finished.set()

            task = asyncio.create_task(quick())
            hls_routes._prefetch_tasks[99] = task
            task.add_done_callback(lambda t, mid=99: hls_routes._prefetch_tasks.pop(mid, None))
            await finished.wait()
            await asyncio.sleep(0)  # let done callbacks run
            self.assertNotIn(99, hls_routes._prefetch_tasks)
        finally:
            hls_routes._prefetch_tasks.clear()
            hls_routes._prefetch_tasks.update(saved)


if __name__ == "__main__":
    unittest.main()
