import os
import asyncio
import importlib
import unittest
from ipaddress import ip_address


os.environ.setdefault("API_ID", "1")
os.environ.setdefault("API_HASH", "test")
os.environ.setdefault("BOT_TOKEN", "1:test")
os.environ.setdefault("BIN_CHANNEL", "-1001")
os.environ.setdefault("OWNER_ID", "1")

from main.server.iptv_routes import (
    _LOGO_CACHE,
    _LOGO_PLACEHOLDER_SVG,
    _cache_logo_result,
    _is_public_import_ip,
    _logo_content_type,
    _logo_cache_key,
    _looks_like_m3u,
    _normalise_logo_url,
    _normalise_import_url,
    _placeholder_logo_result,
    _probe_stream_url,
    _rewrite_m3u_proxy_urls,
    _with_proxied_logo,
    _CHANNEL_SUBRESOURCE_HOSTS as _channel_hosts,
)
iptv_routes_module = importlib.import_module("main.server.iptv_routes")


class IptvUrlImportTest(unittest.TestCase):
    def test_converts_github_blob_url_to_raw_url(self):
        self.assertEqual(
            _normalise_import_url("https://github.com/iptv-org/iptv/blob/master/streams/in.m3u"),
            "https://raw.githubusercontent.com/iptv-org/iptv/master/streams/in.m3u",
        )

    def test_rejects_private_playlist_url(self):
        with self.assertRaises(ValueError):
            _normalise_import_url("http://127.0.0.1/private.m3u")

    def test_rejects_private_logo_url(self):
        with self.assertRaises(ValueError):
            _normalise_logo_url("http://127.0.0.1/logo.png")

    def test_rejects_non_public_resolved_addresses(self):
        self.assertFalse(_is_public_import_ip(ip_address("10.0.0.1")))
        self.assertFalse(_is_public_import_ip(ip_address("169.254.169.254")))
        self.assertTrue(_is_public_import_ip(ip_address("8.8.8.8")))

    def test_public_live_tv_logo_url_is_proxied(self):
        channel = {
            "id": "news",
            "name": "News",
            "logoUrl": "https://cdn.example.test/logos/news.png",
        }

        proxied = _with_proxied_logo(channel)

        self.assertEqual(channel["logoUrl"], "https://cdn.example.test/logos/news.png")
        self.assertRegex(proxied["logoUrl"], r"^/api/live-tv/logo/news\?v=[a-f0-9]{16}$")

    def test_logo_content_type_falls_back_by_image_extension(self):
        self.assertEqual(
            _logo_content_type("application/octet-stream", "https://cdn.example.test/logos/news.webp"),
            "image/webp",
        )
        self.assertEqual(
            _logo_content_type("text/plain", "https://cdn.example.test/logos/news.svg"),
            "image/svg+xml",
        )
        with self.assertRaises(ValueError):
            _logo_content_type("text/html", "https://cdn.example.test/not-a-logo")

    def test_placeholder_logo_result_is_negative_cached(self):
        _LOGO_CACHE.clear()
        iptv_routes_module._LOGO_CACHE_BYTES = 0
        logo_url = "https://cdn.example.test/missing-logo.png"

        content_type, body = _placeholder_logo_result("news", logo_url)

        self.assertEqual(content_type, "image/svg+xml")
        self.assertEqual(body, _LOGO_PLACEHOLDER_SVG)
        self.assertIn(_logo_cache_key("news", logo_url), _LOGO_CACHE)

    def test_logo_cache_respects_total_byte_cap(self):
        old_max = iptv_routes_module._LOGO_CACHE_MAX_BYTES
        try:
            _LOGO_CACHE.clear()
            iptv_routes_module._LOGO_CACHE_BYTES = 0
            iptv_routes_module._LOGO_CACHE_MAX_BYTES = 10

            _cache_logo_result("one", "https://cdn.example.test/one.png", "image/png", b"123456", 60)
            _cache_logo_result("two", "https://cdn.example.test/two.png", "image/png", b"abcdef", 60)

            self.assertLessEqual(iptv_routes_module._LOGO_CACHE_BYTES, 10)
            self.assertEqual(len(_LOGO_CACHE), 1)
        finally:
            iptv_routes_module._LOGO_CACHE_MAX_BYTES = old_max
            _LOGO_CACHE.clear()
            iptv_routes_module._LOGO_CACHE_BYTES = 0

    def test_stream_probe_rejects_private_url_before_fetch(self):
        with self.assertRaises(ValueError):
            asyncio.run(_probe_stream_url("http://127.0.0.1/live.m3u8"))

    def test_detects_m3u_content(self):
        self.assertTrue(_looks_like_m3u("#EXTM3U\n#EXTINF:-1,News\nhttps://example.test/stream.m3u8"))
        self.assertFalse(_looks_like_m3u("# Playlists\nhttps://iptv-org.github.io/iptv/categories/news.m3u"))

    def test_rewrites_same_origin_hls_subresources_to_proxy(self):
        text = (
            "#EXTM3U\n"
            '#EXT-X-KEY:METHOD=AES-128,URI="keys/key.bin"\n'
            "#EXTINF:4,\n"
            "segment1.ts\n"
            "#EXTINF:4,\n"
            "https://cdn.example.test/live/segment2.ts\n"
            "#EXTINF:4,\n"
            "https://other.example.test/live/segment3.ts\n"
        )

        rewritten = _rewrite_m3u_proxy_urls(
            text,
            channel_id="news",
            playlist_url="https://cdn.example.test/live/index.m3u8",
            source_url="https://cdn.example.test/live/index.m3u8",
        )

        self.assertIn("/api/live-tv/stream/news?url=https%3A%2F%2Fcdn.example.test%2Flive%2Fsegment1.ts", rewritten)
        self.assertIn('URI="/api/live-tv/stream/news?url=https%3A%2F%2Fcdn.example.test%2Flive%2Fkeys%2Fkey.bin"', rewritten)
        # Cross-origin subresources are ALSO proxied — a channel's CDN chain
        # commonly hops origins after redirects (e.g. jmp2.uk → pluto stitcher),
        # and leaving these raw breaks playback. Hosts are allowlisted per
        # channel instead.
        self.assertIn("/api/live-tv/stream/news?url=https%3A%2F%2Fother.example.test%2Flive%2Fsegment3.ts", rewritten)
        # The allowlist recorded every referenced host for the ?url= check.
        self.assertIn("cdn.example.test", _channel_hosts["news"])
        self.assertIn("other.example.test", _channel_hosts["news"])


class StreamHostPersistenceTest(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self._hosts_backup = dict(_channel_hosts)
        _channel_hosts.clear()
        iptv_routes_module._host_persist_pending.clear()
        iptv_routes_module._CHANNEL_HOSTS_CACHE.clear()

    def tearDown(self):
        _channel_hosts.clear()
        _channel_hosts.update(self._hosts_backup)
        iptv_routes_module._host_persist_pending.clear()
        iptv_routes_module._CHANNEL_HOSTS_CACHE.clear()

    async def test_learned_hosts_are_queued_for_persist_and_merged(self):
        from unittest.mock import patch
        merged = []

        async def fake_merge(cid, hosts):
            merged.append((cid, sorted(hosts)))
            return True

        _rewrite_m3u_proxy_urls(
            "#EXTM3U\nhttps://cdn.example.test/a.ts\nhttps://new.example.test/b.ts\n",
            channel_id="ch1",
            playlist_url="https://cdn.example.test/live.m3u8",
            source_url="https://cdn.example.test/live.m3u8",
        )
        self.assertIn("ch1", iptv_routes_module._host_persist_pending)
        with patch.object(iptv_routes_module.iptv_store, "merge_stream_hosts", fake_merge):
            await iptv_routes_module._flush_channel_hosts()
        self.assertIn(("ch1", ["cdn.example.test", "new.example.test"]), merged)
        self.assertNotIn("ch1", iptv_routes_module._host_persist_pending)

    async def test_proxy_check_falls_back_to_persisted_hosts(self):
        from unittest.mock import patch

        async def fake_get_stream_hosts(cid):
            return ["persisted.example.test"]

        # No in-memory set for this channel — the route would deny everything
        # after a replica restart without the persisted fallback. Hydrate
        # exactly as live_tv_stream does on a denied first check.
        with patch.object(iptv_routes_module.iptv_store, "get_stream_hosts", fake_get_stream_hosts):
            await iptv_routes_module._load_channel_hosts("ch2")
            allowed = iptv_routes_module._channel_host_allowed(
                "ch2", "https://persisted.example.test/live/seg1.ts")
            denied = iptv_routes_module._channel_host_allowed(
                "ch2", "https://evil.example.test/seg.ts")
        self.assertTrue(allowed)
        self.assertFalse(denied)

    async def test_unknown_channel_denies_by_default(self):
        self.assertFalse(iptv_routes_module._channel_host_allowed(
            "ghost", "https://whatever.example.test/seg.ts"))


if __name__ == "__main__":
    unittest.main()
