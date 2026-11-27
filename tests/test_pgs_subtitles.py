"""Tests for embedded image-based (PGS) subtitle support.

Covers the server contract added with client-side PGS rendering:

  1. ``list.json`` exposes image-based probe tracks as ``kind: "pgs"``
     entries alongside text and external sidecar tracks.
  2. ``/sub/{key}/pgs-{n}.sup`` serves cached bytes, extracts on demand
     (detached task survives the request), returns 503 while a big demux
     is still running, 404 when the track isn't an image track, and skips
     Mongo persistence for blobs over the 15 MB store cap.
  3. ``hls.extract_pgs_sup`` demuxes with ``-c copy -f sup`` and returns
     None on ffmpeg failure.
"""
import asyncio
import json
import os
import unittest
from unittest.mock import AsyncMock, patch

from aiohttp.test_utils import make_mocked_request

os.environ.setdefault("API_ID", "1")
os.environ.setdefault("API_HASH", "test")
os.environ.setdefault("BOT_TOKEN", "1:test")
os.environ.setdefault("BIN_CHANNEL", "-1001")
os.environ.setdefault("OWNER_ID", "1")

from main.utils import hls as hls_module  # noqa: E402
from main.utils.hls import ProbeResult, SubtitleTrack  # noqa: E402

from main.server import hls_routes  # noqa: E402


def _probe_with_pgs() -> ProbeResult:
    return ProbeResult(
        duration=3600.0,
        video_codec="hevc",
        audio_codec="aac",
        subtitles=(
            SubtitleTrack(index=0, codec="hdmv_pgs_subtitle", language="en", label="English", image_based=True),
            SubtitleTrack(index=1, codec="subrip", language="es", label="Spanish"),
        ),
    )


class PgsListJsonTest(unittest.IsolatedAsyncioTestCase):
    async def test_list_json_advertises_pgs_tracks(self):
        """Image-based probe tracks surface as kind:"pgs" entries with a
        .sup URL; text and external sidecars keep their existing kinds."""
        from main.server.hls_routes import hls_sub_list

        message_id = 11228
        key = f"AgADgAcAAkT_wEU{message_id}"
        request = make_mocked_request("GET", f"/sub/{key}/list.json")
        request._match_info = {"path": key}

        with (
            patch.object(hls_routes, "_resolve", AsyncMock(return_value=(None, None, 0))),
            patch.object(hls_routes.hls, "probe", AsyncMock(return_value=_probe_with_pgs())),
            patch.object(hls_routes.media_index, "get_item", return_value=None),
        ):
            response = await hls_sub_list(request)

        by_kind = {}
        for track in json.loads(response.body):
            by_kind.setdefault(track["kind"], []).append(track)

        self.assertEqual(by_kind["pgs"], [{
            "id": "pgs-0",
            "url": f"/sub/AgADgAcAAkT_wEU{message_id}/pgs-0.sup",
            "language": "en",
            "label": "English",
            "codec": "hdmv_pgs_subtitle",
            "kind": "pgs",
        }])
        self.assertEqual(len(by_kind["embedded"]), 1)
        self.assertEqual(by_kind["embedded"][0]["codec"], "subrip")


class PgsExtractSupTest(unittest.TestCase):
    def test_demux_uses_copy_and_sup_format(self):
        """The .sup demux must be a container-level copy: no re-encode, no
        subtitle filter — that is the entire cost argument for client-side
        rendering."""
        captured = {}

        class _Proc:
            returncode = 0

            async def communicate(self):
                return (b"PG", b"")

        async def _fake_exec(*args, **kwargs):
            captured["args"] = args
            return _Proc()

        async def _run():
            with patch.object(hls_module.asyncio, "create_subprocess_exec", _fake_exec):
                return await hls_module.extract_pgs_sup("http://127.0.0.1/x", 2, file_size=1024 * 1024)

        data = asyncio.run(_run())
        self.assertEqual(data, b"PG")
        args = captured["args"]
        self.assertIn("ffmpeg", args[0])
        i = list(args).index("-map")
        self.assertEqual(args[i + 1], "0:s:2")
        self.assertEqual(list(args)[list(args).index("-c") + 1], "copy")
        self.assertEqual(list(args)[list(args).index("-f") + 1], "sup")

    def test_demux_failure_returns_none(self):
        class _Proc:
            returncode = 1

            async def communicate(self):
                return (b"", b"output pipe open failed")

        async def _fake_exec(*args, **kwargs):
            return _Proc()

        async def _run():
            with patch.object(hls_module.asyncio, "create_subprocess_exec", _fake_exec):
                return await hls_module.extract_pgs_sup("http://127.0.0.1/x", 0, file_size=0)

        self.assertIsNone(asyncio.run(_run()))


class PgsExtractionCacheTest(unittest.IsolatedAsyncioTestCase):
    def _cache_backup(self):
        return (dict(hls_routes._vtt_cache), dict(hls_routes._vtt_tasks))

    def _cache_restore(self, backup):
        hls_routes._vtt_cache.clear()
        hls_routes._vtt_cache.update(backup[0])
        hls_routes._vtt_tasks.clear()
        hls_routes._vtt_tasks.update(backup[1])

    async def test_l2_hit_hydrates_and_short_circuits_extraction(self):
        """Same contract as the VTT path: L2 (Mongo) hit is returned and
        hydrated into the L1 cache the route reads; no demux runs."""
        backup = self._cache_backup()
        try:
            store_calls = {}

            class _Store:
                async def get_subtitle(self, key):
                    store_calls.setdefault("get", []).append(key)
                    return b"SUPDATA"

                async def set_subtitle(self, key, data):
                    raise AssertionError("set_subtitle must not run on an L2 hit")

            async def _fail_demux(src, track, size):
                raise AssertionError("extraction must not run on an L2 hit")

            cache_key = (999, "pgs-0")
            with (
                patch.object(hls_routes, "_sub_store", return_value=_Store()),
                patch.object(hls_routes.hls, "extract_pgs_sup", _fail_demux),
            ):
                result = await hls_routes._extract_pgs_cached(cache_key, "hash", 999, 0)
            self.assertEqual(result, b"SUPDATA")
            # Hydrated for the route's L1 fast path on the next request.
            self.assertEqual(hls_routes._vtt_cache[cache_key][1], b"SUPDATA")
            self.assertEqual(store_calls["get"], ["999:0"])
        finally:
            self._cache_restore(backup)

    async def test_non_image_track_returns_none_without_extraction(self):
        backup = self._cache_backup()
        try:
            with (
                patch.object(hls_routes, "_sub_store", return_value=None),
                patch.object(hls_routes.hls, "probe", AsyncMock(return_value=_probe_with_pgs())),
            ):
                # Track 1 is subrip (text) — the .sup extractor must refuse it.
                result = await hls_routes._extract_pgs_cached((998, "pgs-1"), "hash", 998, 1)
            self.assertIsNone(result)
        finally:
            self._cache_restore(backup)

    async def test_extraction_result_cached_and_persisted_when_small(self):
        backup = self._cache_backup()
        try:
            store_calls = {}

            class _Store:
                async def get_subtitle(self, key):
                    store_calls.setdefault("get", []).append(key)
                    return None

                async def set_subtitle(self, key, data):
                    store_calls.setdefault("set", []).append((key, data))

            async def _fake_demux(src, track, size):
                return b"PG-SUP-BYTES"

            cache_key = (997, "pgs-0")
            with (
                patch.object(hls_routes, "_sub_store", return_value=_Store()),
                patch.object(hls_routes.hls, "probe", AsyncMock(return_value=_probe_with_pgs())),
                patch.object(hls_routes.hls, "extract_pgs_sup", _fake_demux),
            ):
                result = await hls_routes._extract_pgs_cached(cache_key, "hash", 997, 0)

            self.assertEqual(result, b"PG-SUP-BYTES")
            self.assertIn(cache_key, hls_routes._vtt_cache)
            self.assertEqual(hls_routes._vtt_cache[cache_key][1], b"PG-SUP-BYTES")
            self.assertEqual(store_calls["set"][0][0], "997:0")
        finally:
            self._cache_restore(backup)

    async def test_oversized_result_skips_mongo_persistence(self):
        backup = self._cache_backup()
        try:
            set_calls = []

            class _Store:
                async def get_subtitle(self, key):
                    return None

                async def set_subtitle(self, key, data):
                    set_calls.append((key, data))

            async def _fake_demux(src, track, size):
                return b"x" * (hls_routes._PGS_L2_MAX_BYTES + 1)

            cache_key = (996, "pgs-0")
            with (
                patch.object(hls_routes, "_sub_store", return_value=_Store()),
                patch.object(hls_routes.hls, "probe", AsyncMock(return_value=_probe_with_pgs())),
                patch.object(hls_routes.hls, "extract_pgs_sup", _fake_demux),
            ):
                result = await hls_routes._extract_pgs_cached(cache_key, "hash", 996, 0)

            # Served from L1 (per-request cost already paid) but never written
            # to Mongo — the 15 MB store cap would reject it anyway.
            self.assertEqual(len(result), hls_routes._PGS_L2_MAX_BYTES + 1)
            self.assertIn(cache_key, hls_routes._vtt_cache)
            self.assertEqual(set_calls, [])
        finally:
            self._cache_restore(backup)


if __name__ == "__main__":
    unittest.main()
