"""Revocation-denylist hydration — logged-out tokens must survive restarts.

Regression: the Mongo-backed denylist was write-only. A fresh process (and
therefore every replica) started with an empty in-memory set, so a Bearer
token copied before logout stayed valid for its full 30-day TTL.
"""
from __future__ import annotations

import asyncio
import os
import unittest
from datetime import datetime, timedelta, timezone
from unittest.mock import ANY, patch

os.environ.setdefault("API_ID", "1")
os.environ.setdefault("API_HASH", "a" * 32)
os.environ.setdefault("BOT_TOKEN", "1:test")
os.environ.setdefault("BIN_CHANNEL", "-100")
os.environ.setdefault("OWNER_ID", "1")

from main.utils import user_auth


class _FakeCollection:
    def __init__(self, docs):
        self._docs = docs
        self.queries = []

    def find(self, query, projection=None):
        self.queries.append(query)

        async def _aiter():
            for doc in self._docs:
                yield doc

        return _aiter()


class _FakeDb(dict):
    def __getitem__(self, name):
        return self.setdefault(name, _FakeCollection([]))


class LoadRevokedJtisTest(unittest.TestCase):
    def setUp(self):
        # Isolate the module-level denylist per test.
        patcher = patch.object(user_auth, "_revoked_jtis", set())
        patcher.start()
        self.addCleanup(patcher.stop)

    def test_loads_unexpired_jtis_into_memory(self):
        future = datetime.now(timezone.utc) + timedelta(hours=1)
        db = _FakeDb()
        db["revoked_jtis"] = _FakeCollection([
            {"_id": "aaa111", "exp": future},
            {"_id": "bbb222", "exp": future},
        ])
        with patch.object(user_auth, "_get_db", return_value=db):
            count = asyncio.run(user_auth.load_revoked_jtis())
        self.assertEqual(count, 2)
        self.assertTrue(user_auth.is_revoked_sync("aaa111"))
        self.assertTrue(user_auth.is_revoked_sync("bbb222"))
        self.assertFalse(user_auth.is_revoked_sync("ccc333"))

    def test_query_filters_on_unexpired_only(self):
        db = _FakeDb()
        coll = _FakeCollection([])
        db["revoked_jtis"] = coll
        with patch.object(user_auth, "_get_db", return_value=db):
            asyncio.run(user_auth.load_revoked_jtis())
        # exp >= now cutoff — expired rows are skipped (they would fail
        # decode_token's exp check anyway) and the TTL index prunes them.
        self.assertEqual(coll.queries, [{"exp": {"$gte": ANY}}])

    def test_mongo_unavailable_is_silent_noop(self):
        with patch.object(user_auth, "_get_db", return_value=None):
            count = asyncio.run(user_auth.load_revoked_jtis())
        self.assertEqual(count, 0)

    def test_existing_revocations_survive_failed_refresh(self):
        # A refresh pass that throws must never evict locally-known jtis —
        # Mongo may be mid-outage while local logouts exist.
        user_auth._revoked_jtis.add("local777")
        with patch.object(user_auth, "_get_db", side_effect=RuntimeError("down")):
            count = asyncio.run(user_auth.load_revoked_jtis())
        self.assertEqual(count, 0)
        self.assertTrue(user_auth.is_revoked_sync("local777"))


if __name__ == "__main__":
    unittest.main()
