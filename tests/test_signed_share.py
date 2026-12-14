"""Signed share-link minting (M4) — /s/{token} must have a minter."""
from __future__ import annotations

import json
import os
import unittest
from unittest.mock import patch

from aiohttp.test_utils import make_mocked_request

os.environ.setdefault("API_ID", "1")
os.environ.setdefault("API_HASH", "a" * 32)
os.environ.setdefault("BOT_TOKEN", "1:test")
os.environ.setdefault("BIN_CHANNEL", "-100")
os.environ.setdefault("OWNER_ID", "1")

from main.server import spa_routes
from main.utils import signed_link


class FakeItem:
    secure_hash = "abcDEF-xyz"
    message_id = 42
    hidden = False
    media_kind = "video"


def _request():
    return make_mocked_request(
        "POST", "/api/app/share/abcDEF-xyz42",
        match_info={"key": "abcDEF-xyz42"},
        headers={"Authorization": "Bearer tok"},
    )


class SignedShareTest(unittest.IsolatedAsyncioTestCase):
    async def test_mints_verifiable_token(self):
        with patch.object(spa_routes, "get_user", return_value={"sub": 1}), \
             patch.object(spa_routes.media_index, "get_item", return_value=FakeItem()):
            resp = await spa_routes.api_create_signed_share(_request())
        data = json.loads(resp.text)
        self.assertTrue(data["url"].startswith("/s/"))
        self.assertEqual(data["expiresIn"], 86400)
        self.assertEqual(signed_link.verify_signed(data["url"][3:]), 42)

    async def test_ttl_clamped_both_ways(self):
        for requested, expected in ((10, 60), (10 ** 9, 7 * 24 * 60 * 60), ("junk", 86400), (None, 86400)):
            req = _request()

            async def fake_json(_req=None, _value=requested):
                return {"ttlSeconds": _value}

            req.json = fake_json
            with patch.object(spa_routes, "get_user", return_value={"sub": 1}), \
                 patch.object(spa_routes.media_index, "get_item", return_value=FakeItem()):
                resp = await spa_routes.api_create_signed_share(req)
            self.assertEqual(json.loads(resp.text)["expiresIn"], expected)

    async def test_hidden_item_denied(self):
        FakeItem.hidden = True
        try:
            with patch.object(spa_routes, "get_user", return_value={"sub": 1}), \
                 patch.object(spa_routes.media_index, "get_item", return_value=FakeItem()):
                resp = await spa_routes.api_create_signed_share(_request())
            self.assertEqual(resp.status, 404)
        finally:
            FakeItem.hidden = False

    async def test_unknown_key_denied(self):
        with patch.object(spa_routes, "_parse_watch_key", return_value=None):
            resp = await spa_routes.api_create_signed_share(_request())
        self.assertEqual(resp.status, 404)


if __name__ == "__main__":
    unittest.main()
