"""
HLS routes — playlist + per-segment ffmpeg streamer.

URL shape mirrors the existing /watch/{hash}{id} convention so the hash check
is identical and unchanged callers can build URLs predictably.

    GET /hls/{hash}{id}/playlist.m3u8
    GET /hls/{hash}{id}/seg-{n}.ts
"""

import asyncio
import json
import logging
import os
import re
import time

from aiohttp import web

from main import StreamBot
from main.bot import multi_clients, work_loads
from main.server.exceptions import FIleNotFound, InvalidHash
from main.utils import hls, hls_session, media_index, skeleton_cache, ByteStreamer
from main.utils.subtitles import srt_to_vtt
from main.utils.file_properties import matches_secure_hash
from main.vars import Var


routes = web.RouteTableDef()
_PATH_RE = re.compile(r"^([A-Za-z0-9_-]*[A-Za-z_-])(\d+)$")

_class_cache: dict = {}
# In-flight skeleton prefetches keyed by message_id. Strong references keep
# the tasks GC-safe; a done-callback prunes each entry on completion so the
# dict can't accumulate one dead Task per distinct message over process life.
_prefetch_tasks: dict = {}


def _parse_path(raw: str):
    m = _PATH_RE.match(raw)
    if not m:
        raise web.HTTPBadRequest(text="Malformed path")
    return m.group(1), int(m.group(2))


async def _resolve(message_id: int, secure_hash: str):
    """Returns (file_id, byte_streamer, client_index) and validates the hash."""
    index = min(work_loads, key=work_loads.get) if work_loads else 0
    client = multi_clients.get(index, StreamBot)
    streamer = _class_cache.get(client)
    if streamer is None:
        streamer = ByteStreamer(client)
        _class_cache[client] = streamer
    file_id = await streamer.get_file_properties(message_id)
    # Keep HLS/subtitle URLs compatible with the direct stream route.  Older
    # catalogue rows can contain a valid legacy hash for their message ID;
    # rejecting it here made the video stream work while /sub and /hls failed.
    item = media_index.get_item(message_id)
    catalogued_hash = getattr(item, "secure_hash", "") if item else ""
    if not matches_secure_hash(
        file_id.unique_id,
        secure_hash,
        catalogued_hash=catalogued_hash,
    ):
        raise InvalidHash
    return file_id, streamer, index


async def _handle_missing(message_id: int) -> None:
    if Var.IS_LEADER:
        await media_index.confirm_and_remove_missing(StreamBot, Var.BIN_CHANNEL, message_id)
    else:
        # Replicas are read-only against the catalogue; leader reconciliation
        # owns removals.
        logging.info("hls: msg %d missing; catalogue cleanup left to leader (ROLE=replica)", message_id)


@routes.get(r"/hls/{path:[^/]+}/playlist.m3u8")
async def hls_playlist(request: web.Request) -> web.Response:
    try:
        secure_hash, message_id = _parse_path(request.match_info["path"])
        file_id, streamer, index = await _resolve(message_id, secure_hash)
    except InvalidHash as e:
        raise web.HTTPForbidden(text=e.message)
    except FIleNotFound as e:
        await _handle_missing(message_id)
        raise web.HTTPNotFound(text=e.message)

    source_url = hls.internal_stream_url(secure_hash, message_id)
    probe = await hls.probe(message_id, source_url)

    if not probe.hls_compatible:
        logging.info(
            "HLS not compatible for msg %d (video=%s audio=%s duration=%s)",
            message_id, probe.video_codec, probe.audio_codec, probe.duration,
        )
        raise web.HTTPUnsupportedMediaType(text="HLS not supported for this codec")

    # Warm the skeleton cache in the background. By the time the browser asks
    # for segments, ffmpeg's header + Cues reads will hit our in-memory cache
    # instead of round-tripping to Telegram for every seek. One task per
    # message: the strong ref keeps it GC-safe and dedupes player retries
    # that hit the playlist twice in quick succession.
    _prefetch_task = asyncio.create_task(
        skeleton_cache.prefetch_skeleton(
            message_id, file_id.file_size, streamer, file_id, index
        )
    )
    _prefetch_task.add_done_callback(
        lambda t, mid=message_id: _prefetch_tasks.pop(mid, None)
    )
    _prefetch_tasks[message_id] = _prefetch_task

    # Clamp to the actual track count so a rogue ?a=99 on a video-only file
    # can't create unbounded (message_id, N) session keys.
    try:
        _a = int(request.query.get("a", "0"))
    except ValueError:
        _a = 0
    audio_index = max(0, min(_a, len(probe.audio_tracks) - 1)) if probe.audio_tracks else 0

    # fMP4 remux sessions (vp9/av1/h264 copy) just change the segment
    # extension; the manifest shape is identical because each .m4s carries
    # its own moov.
    seg_ext = "m4s" if probe.remux_fmp4 else "ts"
    seg_template = f"seg-{{n}}.{seg_ext}?a={audio_index}"
    body = hls.build_playlist(probe, seg_template)
    return web.Response(
        text=body,
        content_type="application/vnd.apple.mpegurl",
        headers={
            "Cache-Control": "public, max-age=300",
            "Access-Control-Allow-Origin": "*",
        },
    )


@routes.get(r"/hls/{path:[^/]+}/seg-{n:\d+}.ts")
@routes.get(r"/hls/{path:[^/]+}/seg-{n:\d+}.m4s")
async def hls_segment(request: web.Request) -> web.StreamResponse:
    try:
        secure_hash, message_id = _parse_path(request.match_info["path"])
        file_id, _, _ = await _resolve(message_id, secure_hash)
    except InvalidHash as e:
        raise web.HTTPForbidden(text=e.message)
    except FIleNotFound as e:
        await _handle_missing(message_id)
        raise web.HTTPNotFound(text=e.message)

    n = int(request.match_info["n"])
    source_url = hls.internal_stream_url(secure_hash, message_id)
    probe = await hls.probe(message_id, source_url)
    if not probe.hls_compatible:
        raise web.HTTPUnsupportedMediaType(text="HLS not supported for this codec")
    if n >= probe.segment_count:
        raise web.HTTPNotFound(text="Segment out of range")

    # Clamp to the actual track count so a rogue ?a=99 on a video-only file
    # can't create unbounded (message_id, N) session keys.
    try:
        _a = int(request.query.get("a", "0"))
    except ValueError:
        _a = 0
    audio_index = max(0, min(_a, len(probe.audio_tracks) - 1)) if probe.audio_tracks else 0

    # One long-lived ffmpeg per (file, audio_track) produces segments to /tmp;
    # we just serve the file when it's on disk. Backward seeks within already-
    # produced segments are free; forward seek beyond the current cursor
    # restarts ffmpeg from the seek point.
    #
    # Browser-decodable MP4-muxable codecs (H.264/VP9/AV1, 8-bit) take the
    # -c copy fMP4 path: no encode slot, no CPU. Everything else — HEVC,
    # 10-bit, exotic containers — is re-encoded to AVC/AAC. Even an H.264
    # transcode source can carry timestamp discontinuities that are harmless
    # for a direct file stream but fatal to Chrome's MSE append pipeline;
    # re-encoding guarantees monotonic AVC/AAC segment timestamps and
    # keyframes at every advertised HLS boundary.
    use_fmp4 = probe.remux_fmp4
    try:
        session = await hls_session.get_or_start(
            message_id, source_url, probe.duration, hls.selected_audio_codec(probe, audio_index),
            audio_index=audio_index,
            transcode_video=not use_fmp4,
            fmp4=use_fmp4,
            source_size=file_id.file_size,
        )
        seg_path = await session.request(n)
    except hls_session.HlsSessionCapacityError as exc:
        logging.info("hls_session msg=%d unavailable: %s", message_id, exc)
        raise web.HTTPServiceUnavailable(
            text="HLS capacity is busy; retry shortly",
            headers={"Retry-After": "5"},
        )
    if seg_path is None:
        logging.warning("hls_session msg=%d segment %d timed out", message_id, n)
        raise web.HTTPGatewayTimeout(text="segment generation timed out")

    return web.FileResponse(
        path=seg_path,
        headers={
            "Cache-Control": "public, max-age=3600",
            "Access-Control-Allow-Origin": "*",
            "Content-Type": "video/mp4" if use_fmp4 else "video/mp2t",
        },
    )


# --- Audio track list --------------------------------------------------

@routes.get(r"/hls/{path:[^/]+}/audio-list.json")
async def hls_audio_list(request: web.Request) -> web.Response:
    """Return available audio tracks for a media file.

    Returns [] when there is only one audio track (no UI needed).
    """
    try:
        secure_hash, message_id = _parse_path(request.match_info["path"])
        await _resolve(message_id, secure_hash)
    except InvalidHash as e:
        raise web.HTTPForbidden(text=e.message)
    except FIleNotFound as e:
        await _handle_missing(message_id)
        raise web.HTTPNotFound(text=e.message)

    probe = await hls.probe(message_id, hls.internal_stream_url(secure_hash, message_id))

    # Only expose the list when there are multiple tracks — single-track
    # files return [] so the client knows not to render any switcher UI.
    if len(probe.audio_tracks) <= 1:
        tracks = []
    else:
        tracks = [
            {
                "index": t.index,
                "language": t.language,
                "label": t.label,
                "codec": t.codec,
            }
            for t in probe.audio_tracks
        ]

    return web.json_response(
        tracks,
        headers={
            "Cache-Control": "public, max-age=300",
            "Access-Control-Allow-Origin": "*",
        },
    )


# --- Subtitles ---------------------------------------------------------

# In-memory cache for extracted WebVTT bytes. Keyed by (message_id, track).
_VTT_CACHE_TTL = 60 * 60  # 1h — source is immutable
_vtt_cache: dict = {}
_vtt_locks: dict = {}
# In-flight extraction tasks, keyed by (message_id, track). Detached from any
# single request so a client disconnect / gateway 504 doesn't kill ffmpeg —
# extraction finishes and caches, so a reload serves it instantly.
_vtt_tasks: dict = {}
# Return a retryable response promptly while the detached extraction carries
# on. The app player polls this endpoint, so it can recover without a manual
# refresh once the VTT reaches cache; keeping this modest also avoids holding
# Koyeb edge connections open for a whole probe/extraction cycle.
_VTT_WAIT_BUDGET = 15


def _sub_store_key(message_id: int, track: int) -> str:
    return f"{message_id}:{track}"


# Count cap plus a byte budget: PGS .sup tracks routinely exceed 15 MB (the
# Mongo L2 cap), so an entry-count-only bound still allowed ~64 such blobs
# pinned in RSS — multi-GB on a track-heavy library. Mirror the byte-budget
# pattern iptv_routes uses for its logo cache.
_VTT_MAX_ENTRIES = 64
_VTT_L1_MAX_BYTES = int(os.environ.get("SUB_L1_CACHE_MAX_BYTES", str(64 * 1024 * 1024)))
_vtt_cache_bytes = 0


def _vtt_cache_set(cache_key, data: bytes) -> None:
    """Insert into the L1 VTT cache and trim expired/oldest entries.

    Entries were previously only TTL-checked on read, so the dict (and its
    per-key locks) grew without bound for the life of the process.
    """
    global _vtt_cache_bytes
    # Oversized blobs (>1/4 of the budget) are served once and not cached —
    # pinning one multi-hundred-MB .sup would evict everything else.
    if len(data) > _VTT_L1_MAX_BYTES // 4:
        return
    now = time.monotonic()
    # Re-sets must replace the old entry's byte count, not add to it —
    # subtitle re-extraction over the same key would otherwise inflate the
    # accounting and evict entries that still fit the budget.
    old = _vtt_cache.get(cache_key)
    if old is not None:
        _vtt_cache_bytes -= len(old[1])
    _vtt_cache[cache_key] = (now, data)
    _vtt_cache_bytes += len(data)
    for key in [k for k, (ts, _) in _vtt_cache.items() if now - ts >= _VTT_CACHE_TTL]:
        _vtt_cache_bytes -= len(_vtt_cache.pop(key)[1])
        _vtt_locks.pop(key, None)
    while len(_vtt_cache) > _VTT_MAX_ENTRIES or (
        _vtt_cache_bytes > _VTT_L1_MAX_BYTES and len(_vtt_cache) > 1
    ):
        oldest = min(_vtt_cache, key=lambda k: _vtt_cache[k][0])
        _vtt_cache_bytes -= len(_vtt_cache.pop(oldest)[1])
        _vtt_locks.pop(oldest, None)


async def _extract_vtt_cached(cache_key, secure_hash: str, message_id: int, track: int):
    """Return a subtitle track as WebVTT from L2 (Mongo) or by extracting.

    A large MKV subrip track requires ffmpeg to demux the whole (Telegram-
    streamed) file, which can take minutes. Runs as a detached task so it
    survives request cancellation. Persists to Mongo so the demux is paid
    once ever, not once per Koyeb restart.
    """
    store = _sub_store()
    store_key = _sub_store_key(message_id, track)

    # L2 hit — hydrate L1 and return.
    if store is not None:
        try:
            persisted = await store.get_subtitle(store_key)
        except Exception:
            persisted = None
        if persisted:
            _vtt_cache_set(cache_key, persisted)
            return persisted

    src = hls.internal_stream_url(secure_hash, message_id)
    probe = await hls.probe(message_id, src)
    if not any(s.index == track for s in probe.subtitles):
        return None
    item = media_index.get_item(message_id)
    file_size = int(getattr(item, "file_size", 0) or 0) if item is not None else 0
    data = await hls.extract_subtitle_vtt(src, track, file_size)
    if not data:
        return None
    _vtt_cache_set(cache_key, data)
    if store is not None:
        try:
            await store.set_subtitle(store_key, data)
        except Exception:
            logging.exception("hls: subtitle L2 persist failed for %s", store_key)
    return data


def _sub_store():
    """Lazy MongoDB store accessor; None when Mongo isn't configured."""
    try:
        from main.utils import media_index
        return media_index._store
    except Exception:
        return None


@routes.get(r"/sub/{path:[^/]+}/list.json")
async def hls_sub_list(request: web.Request) -> web.Response:
    """Returns the available subtitle tracks: text-based (WebVTT), external
    sidecars, and image-based PGS (raw .sup for client-side rendering)."""
    try:
        secure_hash, message_id = _parse_path(request.match_info["path"])
        await _resolve(message_id, secure_hash)
    except InvalidHash as e:
        raise web.HTTPForbidden(text=e.message)
    except FIleNotFound as e:
        await _handle_missing(message_id)
        raise web.HTTPNotFound(text=e.message)

    probe = await hls.probe(message_id, hls.internal_stream_url(secure_hash, message_id))
    # Text codecs get WebVTT URLs; image-based (PGS) streams are appended
    # below as .sup entries for the client-side canvas renderer — a .vtt URL
    # for them would 404 in the extract path.
    tracks = [
        {
            "id": str(s.index),
            "url": f"/sub/{secure_hash}{message_id}/{s.index}.vtt",
            "language": s.language,
            "label": s.label,
            "codec": s.codec,
            "kind": "embedded",
        }
        for s in probe.subtitles
        if not s.image_based
    ]

    item = media_index.get_item(message_id)
    if item is not None:
        for s in item.subtitles:
            tracks.append({
                "id": f"ext-{s.bin_message_id}",
                "url": f"/sub/{secure_hash}{message_id}/ext-{s.bin_message_id}.vtt",
                "language": s.language,
                "label": s.label or (s.language.upper() if s.language else "External"),
                "codec": "",
                "kind": "external",
            })

    for s in probe.subtitles:
        if s.image_based:
            tracks.append({
                "id": f"pgs-{s.index}",
                "url": f"/sub/{secure_hash}{message_id}/pgs-{s.index}.sup",
                "language": s.language,
                "label": s.label or (s.language.upper() if s.language else f"Track {s.index + 1}"),
                "codec": s.codec,
                "kind": "pgs",
            })

    return web.json_response(
        tracks,
        headers={
            "Cache-Control": "public, max-age=60",
            "Access-Control-Allow-Origin": "*",
        },
    )


@routes.get(r"/sub/{path:[^/]+}/ext-{bin_id:\d+}.vtt")
async def hls_sub_external_vtt(request: web.Request) -> web.Response:
    """Serve an external sidecar .srt/.vtt as WebVTT.

    The secure_hash in the path authenticates the video; the bin_id must be
    listed in that video's HubItem.subtitles, otherwise the request is
    refused (prevents using one video's hash to read arbitrary BIN files).
    """
    try:
        secure_hash, message_id = _parse_path(request.match_info["path"])
        await _resolve(message_id, secure_hash)
    except InvalidHash as e:
        raise web.HTTPForbidden(text=e.message)
    except FIleNotFound as e:
        await _handle_missing(message_id)
        raise web.HTTPNotFound(text=e.message)

    bin_id = int(request.match_info["bin_id"])
    item = media_index.get_item(message_id)
    sub = None
    if item is not None:
        sub = next((s for s in item.subtitles if s.bin_message_id == bin_id), None)
    if sub is None:
        raise web.HTTPNotFound(text="subtitle not found for this video")

    cache_key = (message_id, f"ext-{bin_id}")
    entry = _vtt_cache.get(cache_key)
    now = time.monotonic()
    if entry and (now - entry[0]) < _VTT_CACHE_TTL:
        data = entry[1]
    else:
        lock = _vtt_locks.setdefault(cache_key, asyncio.Lock())
        async with lock:
            entry = _vtt_cache.get(cache_key)
            if entry and (time.monotonic() - entry[0]) < _VTT_CACHE_TTL:
                data = entry[1]
            else:
                try:
                    bytesio = await StreamBot.download_media(
                        message=await StreamBot.get_messages(Var.BIN_CHANNEL, bin_id),
                        in_memory=True,
                    )
                except Exception:
                    logging.exception("failed to download sidecar bin:%d", bin_id)
                    raise web.HTTPInternalServerError(text="subtitle fetch failed")
                if bytesio is None:
                    raise web.HTTPNotFound(text="subtitle source missing")
                raw = bytesio.getvalue() if hasattr(bytesio, "getvalue") else bytes(bytesio)
                data = srt_to_vtt(raw)
                _vtt_cache_set(cache_key, data)

    return web.Response(
        body=data,
        content_type="text/vtt",
        charset="utf-8",
        headers={
            "Cache-Control": "public, max-age=3600",
            "Access-Control-Allow-Origin": "*",
            "Content-Length": str(len(data)),
        },
    )


_PGS_WAIT_BUDGET = 15  # mirrors _VTT_WAIT_BUDGET: poll-friendly retry, extraction continues detached
# Mongo L2 caps persisted blobs at 15 MB; PGS tracks commonly exceed that.
# Cache in L1 always, persist only when small enough.
_PGS_L2_MAX_BYTES = 15 * 1024 * 1024


async def _extract_pgs_cached(cache_key, secure_hash: str, message_id: int, track: int):
    """Return a PGS track as raw .sup bytes from L2 (Mongo) or by demuxing.

    Same lifecycle as _extract_vtt_cached: detached execution, L1 TTL cache,
    best-effort Mongo persistence so the full-file demux is paid once ever.
    """
    store = _sub_store()
    store_key = _sub_store_key(message_id, track)

    if store is not None:
        try:
            persisted = await store.get_subtitle(store_key)
        except Exception:
            persisted = None
        if persisted:
            _vtt_cache_set(cache_key, persisted)
            return persisted

    src = hls.internal_stream_url(secure_hash, message_id)
    probe = await hls.probe(message_id, src)
    track_info = next(
        (s for s in probe.subtitles if s.image_based and s.index == track), None,
    )
    if track_info is None:
        return None
    item = media_index.get_item(message_id)
    file_size = int(getattr(item, "file_size", 0) or 0) if item is not None else 0
    data = await hls.extract_pgs_sup(src, track, file_size)
    if not data:
        return None
    _vtt_cache_set(cache_key, data)
    if store is not None and len(data) <= _PGS_L2_MAX_BYTES:
        try:
            await store.set_subtitle(store_key, data)
        except Exception:
            logging.exception("hls: PGS L2 persist failed for %s", store_key)
    return data


@routes.get(r"/sub/{path:[^/]+}/pgs-{track:\d+}.sup")
async def hls_sub_pgs_sup(request: web.Request) -> web.Response:
    """Serve an embedded image-based subtitle track as a raw .sup stream.

    The client (libpgs canvas renderer) parses and draws the presentation
    graphics itself; no server-side rendering or transcode is involved. The
    demux reads the whole file sequentially, so big tracks return 503 with
    Retry-After while the detached extraction continues (same contract as
    the VTT route).
    """
    try:
        secure_hash, message_id = _parse_path(request.match_info["path"])
        await _resolve(message_id, secure_hash)
    except InvalidHash as e:
        raise web.HTTPForbidden(text=e.message)
    except FIleNotFound as e:
        await _handle_missing(message_id)
        raise web.HTTPNotFound(text=e.message)

    track = int(request.match_info["track"])
    cache_key = (message_id, f"pgs-{track}")

    entry = _vtt_cache.get(cache_key)
    if entry and (time.monotonic() - entry[0]) < _VTT_CACHE_TTL:
        data = entry[1]
    else:
        task = _vtt_tasks.get(cache_key)
        if task is None or task.done():
            task = asyncio.ensure_future(
                _extract_pgs_cached(cache_key, secure_hash, message_id, track)
            )
            _vtt_tasks[cache_key] = task

            def _cleanup(t: "asyncio.Task", key=cache_key) -> None:
                _vtt_tasks.pop(key, None)
                if not t.cancelled():
                    t.exception()
            task.add_done_callback(_cleanup)
        try:
            data = await asyncio.wait_for(asyncio.shield(task), timeout=_PGS_WAIT_BUDGET)
        except asyncio.TimeoutError:
            raise web.HTTPServiceUnavailable(
                text="subtitle still extracting; retry shortly",
                headers={"Retry-After": "5", "Access-Control-Allow-Origin": "*"},
            )
        if not data:
            raise web.HTTPNotFound(text="subtitle track not found or extraction failed")

    return web.Response(
        body=data,
        content_type="application/octet-stream",
        headers={
            "Cache-Control": "public, max-age=3600",
            "Access-Control-Allow-Origin": "*",
            "Content-Length": str(len(data)),
        },
    )


@routes.get(r"/sub/{path:[^/]+}/{track:\d+}.vtt")
async def hls_sub_vtt(request: web.Request) -> web.Response:
    try:
        secure_hash, message_id = _parse_path(request.match_info["path"])
        await _resolve(message_id, secure_hash)
    except InvalidHash as e:
        raise web.HTTPForbidden(text=e.message)
    except FIleNotFound as e:
        await _handle_missing(message_id)
        raise web.HTTPNotFound(text=e.message)

    track = int(request.match_info["track"])
    cache_key = (message_id, track)

    # Serve from cache if fresh.
    entry = _vtt_cache.get(cache_key)
    if entry and (time.monotonic() - entry[0]) < _VTT_CACHE_TTL:
        data = entry[1]
    else:
        # Reuse an in-flight extraction, or start a detached one. ensure_future
        # schedules it on the loop independently of this request so a client
        # disconnect / gateway 504 won't kill ffmpeg mid-demux.
        task = _vtt_tasks.get(cache_key)
        if task is None or task.done():
            task = asyncio.ensure_future(
                _extract_vtt_cached(cache_key, secure_hash, message_id, track)
            )
            _vtt_tasks[cache_key] = task
            # Drop the entry when done so completed tasks don't pin VTT bytes
            # (they live in _vtt_cache / Mongo) and so a failed extraction is
            # retried by the next request instead of being stuck. Retrieve the
            # exception to silence "exception never retrieved" warnings.
            def _cleanup(t: "asyncio.Task", key=cache_key) -> None:
                _vtt_tasks.pop(key, None)
                if not t.cancelled():
                    t.exception()
            task.add_done_callback(_cleanup)
        # Wait up to the budget WITHOUT cancelling the task on timeout (shield),
        # so big-file extractions keep running and cache for the next request.
        try:
            data = await asyncio.wait_for(asyncio.shield(task), timeout=_VTT_WAIT_BUDGET)
        except asyncio.TimeoutError:
            raise web.HTTPServiceUnavailable(
                text="subtitle still extracting; retry shortly",
                headers={"Retry-After": "5", "Access-Control-Allow-Origin": "*"},
            )
        if not data:
            raise web.HTTPNotFound(text="subtitle track not found or extraction failed")

    return web.Response(
        body=data,
        content_type="text/vtt",
        charset="utf-8",
        headers={
            "Cache-Control": "public, max-age=3600",
            "Access-Control-Allow-Origin": "*",
            "Content-Length": str(len(data)),
        },
    )
