"""Admin-managed IPTV channel catalogue.

Phase 1 intentionally stores only channel metadata and stream URLs.  EPG,
catch-up, and provider-token refresh can layer on this later without changing
the public channel shape.
"""

from __future__ import annotations

import asyncio
import json
import logging
import os
import re
import time
import uuid
from pathlib import Path
from typing import Optional

from .iptv_parser import parse_m3u_text


_STORE_FILE = Path(os.environ.get("IPTV_STORE_PATH", "/tmp/iptv_channels.json"))
_lock = asyncio.Lock()
_loaded = False
_channels: dict[str, dict] = {}
_indexed = False


def _now() -> float:
    return time.time()


def _get_db():
    try:
        from main.utils import media_index as _mi

        store = _mi._store
        if store is None or not hasattr(store, "_client"):
            return None
        return store._client[store._db_name]
    except Exception:
        return None


async def _ensure_indexes() -> None:
    global _indexed
    if _indexed:
        return
    db = _get_db()
    if db is None:
        return
    try:
        coll = db["iptv_channels"]
        await coll.create_index("channel_id", unique=True)
        await coll.create_index([("enabled", 1), ("sort_order", 1), ("name", 1)])
        await coll.create_index([("stream_url", 1)], unique=True)
        await coll.create_index("tvg_id")
        _indexed = True
    except Exception:
        logging.exception("iptv_store: ensure_indexes failed")


def is_mongo_available() -> bool:
    return _get_db() is not None


def _clean(value: object, max_len: int = 300) -> str:
    return str(value or "").strip()[:max_len]


def _normalise_url(value: object) -> str:
    url = _clean(value, 2000)
    if not re.match(r"^https?://", url, re.IGNORECASE):
        return ""
    return url


_MISSING = object()

# Safety ceiling for list_channels — well above any real catalogue (largest
# iptv-org playlist ≈ 10k) but prevents unbounded memory if something goes
# wrong with imports.
_LIST_HARD_CAP = int(os.environ.get("IPTV_LIST_HARD_CAP", "12000"))


def _first_present(raw: dict, *keys: str, default: object = _MISSING) -> object:
    for key in keys:
        if key in raw:
            return raw[key]
    return default


def _normalise_channel(raw: dict, existing: dict | None = None) -> dict:
    now = _now()
    channel_id = _clean(raw.get("channel_id") or raw.get("id") or (existing or {}).get("channel_id"), 64)
    if not channel_id:
        channel_id = uuid.uuid4().hex
    name = _clean(raw.get("name"), 160)
    stream_url = _normalise_url(raw.get("stream_url") or raw.get("streamUrl"))
    logo_url = _normalise_url(raw.get("logo_url") or raw.get("logoUrl"))
    category = _clean(raw.get("category"), 80) or "Uncategorized"
    tvg_id = _clean(
        _first_present(raw, "tvg_id", "tvgId", default=(existing or {}).get("tvg_id", "")),
        180,
    )
    tvg_name = _clean(
        _first_present(raw, "tvg_name", "tvgName", default=(existing or {}).get("tvg_name", "")),
        180,
    )
    duration = _clean(_first_present(raw, "duration", default=(existing or {}).get("duration", "-1")), 40) or "-1"
    attrs = _first_present(raw, "attrs", default=(existing or {}).get("attrs", {}))
    if not isinstance(attrs, dict):
        attrs = {}
    extras = _first_present(raw, "extras", default=(existing or {}).get("extras", []))
    if not isinstance(extras, list):
        extras = []
    stream_headers = _first_present(
        raw,
        "stream_headers",
        "streamHeaders",
        default=(existing or {}).get("stream_headers", {}),
    )
    if not isinstance(stream_headers, dict):
        stream_headers = {}
    # Hostnames the manifest chain has actually referenced for this channel
    # (see iptv_routes._remember_channel_host). Persisted so the proxy's
    # subresource allowlist survives restarts and replicas instead of being
    # retrained from scratch after every deploy. Lowercase hostnames only.
    stream_hosts = _first_present(
        raw,
        "stream_hosts",
        "streamHosts",
        default=(existing or {}).get("stream_hosts", []),
    )
    if not isinstance(stream_hosts, list):
        stream_hosts = []
    clean_hosts: list[str] = []
    for _host in stream_hosts:
        _h = _clean(_host, 253).lower()
        # Bare hostname only — scheme/port/path would widen the check.
        if _h and "." in _h and "/" not in _h and ":" not in _h and _h not in clean_hosts:
            clean_hosts.append(_h)
    clean_hosts = clean_hosts[:64]
    try:
        sort_order = int(raw.get("sort_order") if raw.get("sort_order") is not None else raw.get("sortOrder") or 0)
    except (TypeError, ValueError):
        sort_order = 0
    enabled = raw.get("enabled")
    if enabled is None:
        enabled = (existing or {}).get("enabled", True)
    return {
        "channel_id": channel_id,
        "name": name,
        "stream_url": stream_url,
        "logo_url": logo_url,
        "category": category,
        "tvg_id": tvg_id,
        "tvg_name": tvg_name,
        "duration": duration,
        "attrs": {str(k): _clean(v, 1000) for k, v in attrs.items()},
        "extras": [_clean(value, 1000) for value in extras if _clean(value)],
        "stream_headers": {str(k): _clean(v, 1000) for k, v in stream_headers.items()},
        "stream_hosts": clean_hosts,
        "enabled": bool(enabled),
        "sort_order": sort_order,
        "created_at": float((existing or {}).get("created_at") or now),
        "updated_at": now,
    }


def _public_channel(channel: dict) -> dict:
    return {
        "id": channel["channel_id"],
        "name": channel["name"],
        "streamUrl": channel["stream_url"],
        "logoUrl": channel.get("logo_url", ""),
        "category": channel.get("category", "Uncategorized"),
        "tvgId": channel.get("tvg_id", ""),
        "tvgName": channel.get("tvg_name", ""),
        "duration": channel.get("duration", "-1"),
        "attrs": channel.get("attrs", {}),
        "extras": channel.get("extras", []),
        "streamHeaders": channel.get("stream_headers", {}),
        # stream_hosts deliberately omitted: it is server-internal proxy
        # state, not something any client needs.
        "enabled": bool(channel.get("enabled", True)),
        "sortOrder": int(channel.get("sort_order", 0) or 0),
        "createdAt": float(channel.get("created_at", 0) or 0),
        "updatedAt": float(channel.get("updated_at", 0) or 0),
    }


def _sort_key(channel: dict) -> tuple:
    return (
        int(channel.get("sort_order", 0) or 0),
        str(channel.get("category") or "").lower(),
        str(channel.get("name") or "").lower(),
    )


async def _load_json_unlocked() -> None:
    global _loaded
    if _loaded:
        return
    try:
        if not _STORE_FILE.exists():
            _loaded = True
            return
        data = json.loads(_STORE_FILE.read_text(encoding="utf-8"))
        for raw in data.get("channels", []):
            channel = _normalise_channel(raw)
            if channel["name"] and channel["stream_url"]:
                _channels[channel["channel_id"]] = channel
        _loaded = True  # only mark loaded after successful read
    except Exception:
        logging.exception("iptv_store: failed to load JSON store")
        # Do NOT set _loaded — next call will retry the load


def _persist_json_unlocked() -> None:
    try:
        _STORE_FILE.parent.mkdir(parents=True, exist_ok=True)
        payload = {
            "version": 1,
            "saved_at": _now(),
            "channels": sorted(_channels.values(), key=_sort_key),
        }
        tmp = _STORE_FILE.with_suffix(".tmp")
        tmp.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
        tmp.replace(_STORE_FILE)
    except Exception:
        logging.exception("iptv_store: failed to persist JSON store")


async def list_channels(include_disabled: bool = False) -> list[dict]:
    await _ensure_indexes()
    db = _get_db()
    if db is not None:
        query = {} if include_disabled else {"enabled": True}
        try:
            # No sane cap: the catalogue can exceed 2000 after imports, and a
            # silent cursor cap makes every consumer undercount. Full list or
            # nothing.
            cursor = db["iptv_channels"].find(query, projection={"_id": 0})
            docs = await cursor.to_list(length=_LIST_HARD_CAP)
            if docs and len(docs) == _LIST_HARD_CAP:
                logging.warning(
                    "iptv_store: list_channels hit hard cap of %d channels — counts are truncated", _LIST_HARD_CAP,
                )
            return [_public_channel(ch) for ch in sorted(docs, key=_sort_key)]
        except Exception:
            logging.exception("iptv_store: list_channels failed")
            return []

    async with _lock:
        await _load_json_unlocked()
        items = [
            ch for ch in _channels.values()
            if include_disabled or ch.get("enabled", True)
        ]
        return [_public_channel(ch) for ch in sorted(items, key=_sort_key)]


async def get_channel(channel_id: str, include_disabled: bool = False) -> Optional[dict]:
    channel_id = _clean(channel_id, 64)
    if not channel_id:
        return None
    await _ensure_indexes()
    db = _get_db()
    if db is not None:
        query = {"channel_id": channel_id}
        if not include_disabled:
            query["enabled"] = True
        try:
            doc = await db["iptv_channels"].find_one(query, projection={"_id": 0})
            return _public_channel(doc) if doc else None
        except Exception:
            logging.exception("iptv_store: get_channel failed id=%s", channel_id)
            return None

    async with _lock:
        await _load_json_unlocked()
        channel = _channels.get(channel_id)
        if not channel or (not include_disabled and not channel.get("enabled", True)):
            return None
        return _public_channel(channel)


async def save_channel(raw: dict) -> tuple[bool, dict | None, str]:
    await _ensure_indexes()
    channel = _normalise_channel(raw)
    if not channel["name"]:
        return False, None, "Name is required"
    if not channel["stream_url"]:
        return False, None, "A valid http(s) stream URL is required"

    db = _get_db()
    if db is not None:
        try:
            existing_by_id = await db["iptv_channels"].find_one({"channel_id": channel["channel_id"]}, projection={"_id": 0})
            stream_match = await db["iptv_channels"].find_one({"stream_url": channel["stream_url"]}, projection={"_id": 0})
            existing = existing_by_id or stream_match
            if (
                existing_by_id
                and stream_match
                and existing_by_id["channel_id"] != stream_match["channel_id"]
            ):
                await db["iptv_channels"].delete_one({"channel_id": existing_by_id["channel_id"]})
                existing = stream_match
            if channel.get("tvg_id"):
                tvgid_match = await db["iptv_channels"].find_one({"tvg_id": channel["tvg_id"]}, projection={"_id": 0})
                if tvgid_match is None:
                    pass  # no tvg_id match, keep channel_id/stream_url result
                elif existing is None:
                    existing = tvgid_match  # only tvg_id match
                elif existing["channel_id"] != tvgid_match["channel_id"]:
                    # stream_url and tvg_id match different records — stream_url wins, remove the tvg_id duplicate
                    await db["iptv_channels"].delete_one({"channel_id": tvgid_match["channel_id"]})
            if existing:
                raw = {**raw, "channel_id": existing["channel_id"]}
            channel = _normalise_channel(raw, existing)
            await db["iptv_channels"].replace_one(
                {"channel_id": channel["channel_id"]},
                channel,
                upsert=True,
            )
            return True, _public_channel(channel), ""
        except Exception:
            logging.exception("iptv_store: save_channel failed")
            return False, None, "Unable to save channel"

    async with _lock:
        await _load_json_unlocked()
        original_id = channel["channel_id"]
        existing = _channels.get(original_id)
        channel = _normalise_channel(raw, existing)
        duplicate = next(
            (
                item for item in _channels.values()
                if (
                    item["stream_url"] == channel["stream_url"]
                    or (channel.get("tvg_id") and item.get("tvg_id") == channel.get("tvg_id"))
                )
                and item["channel_id"] != channel["channel_id"]
            ),
            None,
        )
        if duplicate:
            # Remove the original id entry before writing under the deduped id.
            # Preserve rich metadata already imported for the duplicate unless
            # the caller explicitly replaces those fields.
            _channels.pop(original_id, None)
            channel = _normalise_channel({**raw, "channel_id": duplicate["channel_id"]}, duplicate)
        _channels[channel["channel_id"]] = channel
        _persist_json_unlocked()
        return True, _public_channel(channel), ""


async def merge_stream_hosts(channel_id: str, hosts) -> bool:
    """Persist hostnames learned from a channel's manifest chain.

    Best-effort: a failed merge only costs the proxy its persisted
    allowlist (it retrains from live manifests); it must never break
    playback, so exceptions are logged and swallowed.
    """
    channel_id = _clean(channel_id, 64)
    if not channel_id:
        return False
    clean: list[str] = []
    for host in hosts:
        h = _clean(host, 253).lower()
        if h and "." in h and "/" not in h and ":" not in h and h not in clean:
            clean.append(h)
    if not clean:
        return True
    try:
        await db_add_stream_hosts(channel_id, clean)
        return True
    except Exception:
        logging.exception("iptv_store: merge_stream_hosts failed id=%s", channel_id)
        return False


async def db_add_stream_hosts(channel_id: str, hosts: list[str]) -> None:
    """Merge learned hostnames into the persisted channel doc (both backends)."""
    db = _get_db()
    if db is not None:
        await db["iptv_channels"].update_one(
            {"channel_id": channel_id},
            {
                "$addToSet": {"stream_hosts": {"$each": hosts}},
                # Re-clamp in case a channel crept past the cap across versions.
                "$set": {"updated_at": _now()},
            },
        )
        # Mongo cannot $slice after $addToSet in one statement; clamp with a
        # follow-up pipeline update when the array gets large.
        try:
            await db["iptv_channels"].update_one(
                {"channel_id": channel_id, "stream_hosts.64": {"$exists": True}},
                [{"$set": {"stream_hosts": {"$slice": ["$stream_hosts", -64]}}}],
            )
        except Exception:
            logging.exception("iptv_store: stream_hosts clamp failed id=%s", channel_id)
        return

    async with _lock:
        await _load_json_unlocked()
        channel = _channels.get(channel_id)
        if channel is None:
            return
        merged = list(channel.get("stream_hosts") or [])
        changed = False
        for host in hosts:
            if host not in merged:
                merged.append(host)
                changed = True
        if changed:
            channel["stream_hosts"] = merged[-64:]
            _persist_json_unlocked()


async def get_stream_hosts(channel_id: str) -> list[str]:
    """Internal allowlist of hosts seen in the channel's manifest chain.

    Reads the stored document directly — `_public_channel` deliberately
    omits `stream_hosts` (server-internal proxy state).
    """
    channel_id = _clean(channel_id, 64)
    if not channel_id:
        return []
    await _ensure_indexes()
    db = _get_db()
    if db is not None:
        try:
            doc = await db["iptv_channels"].find_one(
                {"channel_id": channel_id}, projection={"stream_hosts": 1}
            )
            hosts = (doc or {}).get("stream_hosts") or []
            return [str(h) for h in hosts if _clean(h, 253)]
        except Exception:
            logging.exception("iptv_store: get_stream_hosts failed id=%s", channel_id)
            return []

    async with _lock:
        await _load_json_unlocked()
        channel = _channels.get(channel_id)
        return list(channel.get("stream_hosts") or []) if channel else []


async def delete_channel(channel_id: str) -> bool:
    channel_id = _clean(channel_id, 64)
    if not channel_id:
        return False
    await _ensure_indexes()
    db = _get_db()
    if db is not None:
        try:
            result = await db["iptv_channels"].delete_one({"channel_id": channel_id})
            return result.deleted_count > 0
        except Exception:
            logging.exception("iptv_store: delete_channel failed id=%s", channel_id)
            return False

    async with _lock:
        await _load_json_unlocked()
        existed = _channels.pop(channel_id, None) is not None
        if existed:
            _persist_json_unlocked()
        return existed


def parse_m3u(text: str) -> list[dict]:
    playlist = parse_m3u_text(text)
    return [
        {
            "name": channel.name,
            "stream_url": channel.stream_url,
            "logo_url": channel.logo_url,
            "category": channel.category,
            "tvg_id": channel.tvg_id,
            "tvg_name": channel.tvg_name,
            "duration": channel.duration,
            "attrs": channel.attrs,
            "extras": channel.extras,
            "stream_headers": channel.stream_headers,
            "playlist_attrs": playlist.attrs,
            "enabled": True,
        }
        for channel in playlist.channels
    ]


async def import_m3u(text: str) -> dict:
    parsed = parse_m3u(text)
    max_channels = int(os.environ.get("IPTV_IMPORT_MAX_CHANNELS", "10000"))
    imported = 0
    skipped = 0

    # In-memory dedupe mirrors the JSON path rules: same stream_url or same
    # tvg_id collapses into the earliest channel (keeping its channel_id).
    deduped: list[dict] = []
    by_stream_url: dict[str, dict] = {}
    by_tvg_id: dict[str, dict] = {}
    for raw in parsed[:max_channels]:
        _name = _clean(raw.get("name"), 160)
        _url = _normalise_url(raw.get("stream_url") or raw.get("streamUrl") or "")
        if not _name or not _url:
            skipped += 1
            continue
        tvg_id = _clean(_first_present(raw, "tvg_id", "tvgId", default=""), 180)
        existing = by_stream_url.get(_url) or (by_tvg_id.get(tvg_id) if tvg_id else None)
        if existing is not None:
            skipped += 1
            continue
        channel = _normalise_channel(raw)
        deduped.append(channel)
        by_stream_url[channel["stream_url"]] = channel
        if channel["tvg_id"]:
            by_tvg_id[channel["tvg_id"]] = channel

    db = _get_db()
    if db is not None:
        col = db["iptv_channels"]
        # Load only the keys we need to reconcile against, once.
        projection = {"_id": 0}
        existing_by_id = {doc["channel_id"]: doc async for doc in col.find({}, projection)}
        stream_urls = [channel["stream_url"] for channel in deduped]
        existing_by_url = {
            doc["stream_url"]: doc
            async for doc in col.find({"stream_url": {"$in": stream_urls}}, projection)
        }
        tvg_ids = [channel["tvg_id"] for channel in deduped if channel["tvg_id"]]
        existing_by_tvg = {
            doc["tvg_id"]: doc
            async for doc in col.find({"tvg_id": {"$in": tvg_ids}}, projection)
            if doc.get("tvg_id")
        }
        merged: list[dict] = []
        for channel in deduped:
            existing = (
                existing_by_id.get(channel["channel_id"])
                or existing_by_url.get(channel["stream_url"])
                or existing_by_tvg.get(channel["tvg_id"])
            )
            if existing:
                channel = _normalise_channel({**channel, "channel_id": existing["channel_id"]}, existing)
            merged.append(channel)

        # Bulk upsert in batches — one roundtrip per batch instead of per channel.
        from pymongo import UpdateOne  # Mongo-only path; driver is optional

        operations: list = [
            UpdateOne({"channel_id": channel["channel_id"]}, {"$set": channel}, upsert=True)
            for channel in merged
        ]
        try:
            for offset in range(0, len(operations), 500):
                await col.bulk_write(operations[offset:offset + 500], ordered=False)
            imported = len(merged)
        except Exception:
            logging.exception("iptv_store: bulk import failed")
            return {"parsed": len(parsed), "imported": 0, "skipped": skipped, "channels": []}
        return {"parsed": len(parsed), "imported": imported, "skipped": skipped, "channels": []}

    # JSON path: hold lock once, write file once at the end instead of per-channel
    async with _lock:
        await _load_json_unlocked()
        for channel in deduped:
            duplicate = next(
                (
                    item for item in _channels.values()
                    if (
                        item["stream_url"] == channel["stream_url"]
                        or (channel.get("tvg_id") and item.get("tvg_id") == channel.get("tvg_id"))
                    )
                    and item["channel_id"] != channel["channel_id"]
                ),
                None,
            )
            if duplicate:
                channel["channel_id"] = duplicate["channel_id"]
                channel["created_at"] = duplicate.get("created_at", channel["created_at"])
            _channels[channel["channel_id"]] = channel
            imported += 1
        if imported:
            _persist_json_unlocked()

    return {"parsed": len(parsed), "imported": imported, "skipped": skipped, "channels": []}
