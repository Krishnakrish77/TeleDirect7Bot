# Taken from megadlbot_oss <https://github.com/eyaadh/megadlbot_oss/blob/master/mega/webserver/routes.py>
# Thanks to Eyaadh <https://github.com/eyaadh>

import asyncio
import hashlib
import hmac as _hmac
import ipaddress
import os
import re
import time
import math
import logging
import secrets
import mimetypes
import weakref
from urllib.parse import quote
from aiohttp import web
from aiohttp.http_exceptions import BadStatusLine
from main.bot import multi_clients, work_loads
from main.server.exceptions import FIleNotFound, InvalidHash
from main import Var, utils, StartTime, __version__, StreamBot
from main.utils.custom_dl import MediaSessionUnavailable, TelegramStreamTruncated
from main.utils.download_urls import is_download_query
from main.utils import media_index, rec_engine, skeleton_cache
from main.utils.file_properties import matches_secure_hash
from main.utils.render_template import render_page


routes = web.RouteTableDef()

# ── Stream rate limiting ──────────────────────────────────────────────────
# Only actual Telegram GetFile calls are counted; skeleton cache hits
# (served from memory) are free and not subject to these limits.
_MAX_STREAMS_TOTAL = int(os.environ.get("MAX_STREAMS_TOTAL", "25"))
_MAX_STREAMS_PER_IP = int(os.environ.get("MAX_STREAMS_PER_IP", "8"))
_CLIENT_COOLDOWN_SECONDS = float(os.environ.get("STREAM_CLIENT_COOLDOWN_SECONDS", "30"))
_total_active: int = 0
_ip_active: dict = {}   # ip → concurrent stream count
_client_cooldowns: dict[int, float] = {}


def _trusted_proxy_networks() -> tuple[ipaddress.IPv4Network | ipaddress.IPv6Network, ...]:
    """Parse the explicit proxy allow-list used for forwarded client IPs."""
    networks = []
    for raw in os.environ.get("TRUSTED_PROXY_CIDRS", "").split():
        try:
            networks.append(ipaddress.ip_network(raw, strict=False))
        except ValueError:
            logging.warning("ignoring invalid TRUSTED_PROXY_CIDRS entry %r", raw)
    return tuple(networks)


_TRUSTED_PROXY_NETWORKS = _trusted_proxy_networks()


_LOOPBACK = {"127.0.0.1", "::1", "localhost"}


def _range_not_satisfiable(file_size: int) -> web.HTTPRequestRangeNotSatisfiable:
    return web.HTTPRequestRangeNotSatisfiable(
        headers={"Content-Range": f"bytes */{max(0, int(file_size or 0))}"}
    )


def _normalise_http_range(
    http_range: slice,
    file_size: int,
    *,
    range_header: bool,
) -> tuple[int, int]:
    if file_size <= 0:
        if range_header:
            raise _range_not_satisfiable(file_size)
        return 0, -1
    if not range_header:
        return 0, file_size - 1

    start = http_range.start
    stop = http_range.stop
    if start is not None and start < 0:
        suffix_length = min(-start, file_size)
        if suffix_length <= 0:
            raise _range_not_satisfiable(file_size)
        return file_size - suffix_length, file_size - 1

    start = start or 0
    stop = stop if stop is not None else file_size
    if start < 0 or start >= file_size or stop <= start:
        raise _range_not_satisfiable(file_size)
    return start, min(stop, file_size) - 1


def _content_disposition(disposition: str, file_name: str) -> str:
    fallback = "".join(
        ch if 32 <= ord(ch) < 127 and ch not in {'"', "\\", ";"} else "_"
        for ch in (file_name or "")
    ).strip(" .")
    if not fallback:
        fallback = "download"
    return (
        f'{disposition}; filename="{fallback}"; '
        f"filename*=UTF-8''{quote(file_name or fallback, safe='')}"
    )


def _should_serve_probe_head(
    *,
    download_request: bool,
    range_header: bool,
    from_bytes: int,
    file_size: int,
) -> bool:
    return (
        not download_request
        and not range_header
        and from_bytes == 0
        and file_size > skeleton_cache.HEAD_SIZE
    )

# ── VLC playback tracking ─────────────────────────────────────────────────
# Debounce CW updates: at most one MongoDB write per 30s per (user, message).
_vlc_cw_debounce: dict = {}   # (user_id, message_id) → last progress ts or ("done", deadline)
_vlc_cw_session_started: dict = {}  # (user_id, message_id) → epoch seconds
_VLC_SWEEP_INTERVAL = 300.0   # prune stale tracking entries at most every 5 min
_VLC_ENTRY_TTL = 6 * 60 * 60  # forget sessions older than 6h
_vlc_last_sweep = 0.0


def _vlc_prune(now: float) -> None:
    """Drop VLC tracking entries once they can no longer matter.

    Without this the two dicts grow one key per distinct (user, file)
    streamed — unbounded on a busy library.
    """
    global _vlc_last_sweep
    if now - _vlc_last_sweep < _VLC_SWEEP_INTERVAL:
        return
    _vlc_last_sweep = now
    cutoff = now - _VLC_ENTRY_TTL
    stale = [
        key
        for key, value in _vlc_cw_debounce.items()
        if (value[1] if isinstance(value, tuple) else value) < cutoff
    ]
    for key in stale:
        _vlc_cw_debounce.pop(key, None)
    for key, ts in list(_vlc_cw_session_started.items()):
        if ts < cutoff:
            _vlc_cw_session_started.pop(key, None)


def _vlc_verify(param: str, message_id: int) -> int | None:
    """Return user_id if param is a valid, unexpired VLC tracking token, else None.

    Token format (minted by spa_routes._vlc_tracking_token):
    ``{uid}:{exp}:{hmac_sha256(JWT_SECRET, "uid:message_id:exp")[:32]}``.
    The expiry prevents a leaked VLC URL from writing another user's
    watch history forever.
    """
    from main.vars import Var as _Var
    try:
        uid_str, exp_str, tok = param.split(":", 2)
        uid = int(uid_str)
        exp = int(exp_str)
        if exp < int(time.time()):
            return None
        expected = _hmac.new(
            _Var.JWT_SECRET.encode(),
            f"{uid}:{message_id}:{exp}".encode(),
            hashlib.sha256,
        ).hexdigest()[:32]
        if _hmac.compare_digest(expected, tok):
            return uid
    except Exception as e:
        logging.debug("vlc_verify: malformed token %r — %s", param, e)
    return None


def _vlc_should_track(user_id: int, message_id: int,
                       pct: float, now: float) -> str | None:
    """Pre-flight debounce check before creating a tracking task.

    Returns 'complete', 'progress', or None (skip).
    Called in the request-handling coroutine to avoid spawning tasks
    that would immediately exit via the debounce guard inside _vlc_track.
    """
    _vlc_prune(now)
    if pct < 0.02:
        return None
    key = (user_id, message_id)
    if pct >= 0.90:
        # Require prior progress evidence before marking complete.
        # VLC always issues a tail Range request (pct ≈ 0.95-0.99) on
        # first open to read the MOOV atom / MKV Cues index — before the
        # user has played anything. Without this guard, that one seek
        # falsely records watch-history completion and inflates stats.
        val = _vlc_cw_debounce.get(key)
        if val is None:
            return None   # no prior progress — ignore
        if isinstance(val, tuple) and val[0] == "done":
            # Inside completion cooldown — block re-completion until deadline.
            return None if now < val[1] else None  # never re-complete via VLC
        return "complete"
    # Progress gate: at most one CW write per 30 s.
    val = _vlc_cw_debounce.get(key)
    if isinstance(val, tuple):
        return None  # in completion cooldown; ignore progress too
    if now - (val or 0) < 30:
        return None
    return "progress"


async def _vlc_track(user_id: int, message_id: int,
                     from_bytes: int, file_size: int,
                     action: str) -> None:
    """Update CW progress and WH completion for VLC viewers."""
    from main.utils import ai_rec_store, cw_store, rec_store, wh_store
    from main.utils import media_index as _mi
    item = _mi.get_item(message_id)
    if not item:
        return
    cw_key = f"{item.secure_hash}{item.message_id}"
    title  = item.title or item.file_name or ""

    if action == "complete":
        await wh_store.record(user_id, cw_key, title)
        rec_engine.invalidate_profile(user_id)
        await cw_store.delete_one(user_id, cw_key)
        await rec_store.clear_cached(user_id)
        await ai_rec_store.clear_cached(user_id)
        # Replace the debounce entry with a completion cooldown instead of
        # deleting it.  Deleting caused re-inflation: the next progress event
        # (VLC rewind, re-buffer) would re-add the key, and the next 90%+ seek
        # would fire "complete" again — accounting for the inflated play_count.
        # Cooldown = file duration or 2 hours, whichever is larger.
        dur = float(getattr(_mi.get_item(message_id), "duration", 0) or 0)
        cooldown = max(dur, 7200.0)
        _vlc_cw_debounce[(user_id, message_id)] = ("done", time.time() + cooldown)
        _vlc_cw_session_started.pop((user_id, message_id), None)
    elif action == "progress":
        dur = float(item.duration or 0)
        if dur > 0:
            now = time.time()
            pct = from_bytes / file_size
            pos = pct * dur
            key = (user_id, message_id)
            previous = _vlc_cw_debounce.get(key)
            # A quiet VLC session is a new playback session.  Keeping the
            # original start time while it is active lets CW tombstones reject
            # progress from a player that was open before another device
            # cleared/completed the title.
            if not isinstance(previous, (int, float)) or now - previous > 300:
                _vlc_cw_session_started[key] = now
            session_started = _vlc_cw_session_started.setdefault(key, now)
            _vlc_cw_debounce[(user_id, message_id)] = now
            await cw_store.upsert(user_id, cw_key, pos, dur,
                                   int(now * 1000), title,
                                   int(session_started * 1000))


def _real_ip(request: web.Request) -> str:
    """Return a forwarded client IP only when the peer is a trusted proxy.

    ``X-Forwarded-For`` is user-controlled on a directly reachable origin;
    operators must set TRUSTED_PROXY_CIDRS to their reverse proxy/LB ranges.
    """
    peer = request.remote or "unknown"
    try:
        peer_ip = ipaddress.ip_address(peer)
    except ValueError:
        return peer
    if not any(peer_ip in network for network in _TRUSTED_PROXY_NETWORKS):
        return peer
    xff = request.headers.get("X-Forwarded-For", "")
    if xff:
        forwarded = xff.split(",")[0].strip()
        try:
            return str(ipaddress.ip_address(forwarded))
        except ValueError:
            pass
    return peer


async def _rate_limited_body(gen, ip: str):
    """Wrap a yield_file generator — ONLY decrements; caller already incremented.

    The ``finally`` normally runs when aiohttp exhausts the payload. But when
    the body raises (TelegramStreamTruncated), aiohttp's
    ``AsyncIterablePayload.write_with_length`` has no cleanup on the error
    path — the wrapper stays suspended until GC, releasing the stream slot
    arbitrarily late. ``aclose()`` here unwinds the inner generator (and its
    own finally) synchronously so the slot frees the moment the stream dies.
    """
    try:
        async for chunk in gen:
            yield chunk
    finally:
        # Unwind the wrapper chain synchronously (see _body: aiohttp's payload
        # error path abandons async generators; without aclose the stream
        # slot frees only at GC).
        try:
            await gen.aclose()
        except Exception:
            pass  # the pending exception (if any) must still propagate
        _release_stream_slot(ip)


def _release_stream_slot(ip: str) -> None:
    global _total_active
    _total_active = max(0, _total_active - 1)
    _ip_active[ip] = max(0, _ip_active.get(ip, 1) - 1)
    if not _ip_active.get(ip):
        _ip_active.pop(ip, None)

@routes.get("/healthz", allow_head=True)
async def healthz(_):
    """Liveness + readiness check for orchestrators.

    Returns 200 once the seed has finished; 503 while still seeding
    (so Koyeb's health probe holds traffic out until we're ready).
    An empty catalogue is still a valid ready state.
    """
    from main.utils import media_index
    seed = media_index.seed_state()
    cat_size = media_index.size()
    ready = (not seed.get("running")) and (seed.get("finished_at", 0) > 0)
    body = {
        "status": "ok" if ready else "starting",
        "catalogue_size": cat_size,
        "seed_running": bool(seed.get("running")),
        "seed_finished": seed.get("finished_at", 0) > 0,
        "uptime_s": int(time.time() - StartTime),
    }
    return web.json_response(body, status=200 if ready else 503,
                             headers={"Cache-Control": "no-store"})


@routes.get("/status", allow_head=True)
async def status_route_handler(request):
    # Deployment internals (bot username, client pool, per-client work
    # loads) are useful to an attacker profiling the deployment — require
    # the admin session. Orchestrator health probes use /healthz instead.
    from main.server.admin_routes import _get_admin_user
    if _get_admin_user(request) is None:
        raise web.HTTPForbidden(text="Admin access required")
    return web.json_response(
        {
            "server_status": "running",
            "uptime": utils.get_readable_time(time.time() - StartTime),
            "telegram_bot": "@" + StreamBot.username,
            "connected_bots": len(multi_clients),
            "loads": dict(
                ("bot" + str(c + 1), l)
                for c, (_, l) in enumerate(
                    sorted(work_loads.items(), key=lambda x: x[1], reverse=True)
                )
            ),
            "version": __version__,
        }
    )

@routes.get(r"/watch/{path:\S+}", allow_head=True)
async def watch_handler(request: web.Request):
    try:
        path = request.match_info["path"]
        # Hash is everything before the trailing digit run (message_id).
        # File unique_ids can be 6, 15, 16+ chars — accept any hash
        # ending with a non-digit char followed by the numeric message_id.
        match = re.search(r"^([A-Za-z0-9_-]*[A-Za-z_-])(\d+)$", path)
        if match:
            secure_hash = match.group(1)
            message_id = int(match.group(2))
        else:
            message_id = int(re.search(r"(\d+)(?:\/\S+)?", path).group(1))
            secure_hash = request.rel_url.query.get("hash")
        if is_download_query(request.rel_url.query):
            return await media_streamer(request, message_id, secure_hash)
        item = media_index.get_item(message_id)
        if item is not None and item.secure_hash == secure_hash and item.media_kind == "book":
            raise web.HTTPPermanentRedirect("/books")
        # The server-rendered watch page has been retired. Preserve historic
        # links by sending them into the canonical React player instead.
        target = f"/play/{path}"
        if request.query_string:
            target = f"{target}?{request.query_string}"
        raise web.HTTPPermanentRedirect(target)
        # Generate a per-user-per-video VLC tracking token if the user is signed in.
        # The token is included in the rendered page and appended to the VLC URL so
        # that server-side CW/WH tracking works even when VLC bypasses JS.
        from main.utils.user_auth import decode_token
        from main.vars import Var as _Var
        vlc_user_id = None
        vlc_token   = None
        # Check cookie first, then Authorization header (for Bearer-only sessions)
        _jwt = request.cookies.get("td_session", "")
        if not _jwt:
            _auth = request.headers.get("Authorization", "")
            if _auth.startswith("Bearer "):
                _jwt = _auth[7:]
        if _jwt:
            _u = decode_token(_jwt)
            if _u:
                vlc_user_id = int(_u["sub"])
                vlc_exp = int(time.time()) + 30 * 24 * 60 * 60
                vlc_token = _hmac.new(
                    _Var.JWT_SECRET.encode(),
                    f"{vlc_user_id}:{message_id}:{vlc_exp}".encode(),
                    hashlib.sha256,
                ).hexdigest()[:32]
                vlc_token = f"{vlc_user_id}:{vlc_exp}:{vlc_token}"
        return web.Response(
            text=await render_page(message_id, secure_hash,
                                   vlc_user_id=vlc_user_id,
                                   vlc_token=vlc_token),
            content_type='text/html'
        )
    except InvalidHash as e:
        raise web.HTTPForbidden(text=e.message)
    except FIleNotFound as e:
        raise web.HTTPNotFound(text=e.message)
    except web.HTTPException:
        # We raised this ourselves with a deliberate status code (e.g. 503
        # for a truncated skeleton fetch). Let aiohttp propagate it instead
        # of re-wrapping as 500.
        raise
    except (AttributeError, BadStatusLine, ConnectionResetError):
        return web.HTTPInternalServerError(text="A server error occurred.")
    except Exception as e:
        logging.exception("Unhandled server error")
        raise web.HTTPInternalServerError(text="A server error occurred.")

@routes.get(r"/s/{token:\S+}", allow_head=True)
async def signed_stream_handler(request: web.Request):
    from main.utils.signed_link import verify_signed

    token = request.match_info["token"]
    message_id = verify_signed(token)
    if message_id is None:
        raise web.HTTPForbidden(text="Invalid or expired signed link")
    # Proof is the HMAC signature itself, not the public capability hash.
    # The catalogue lookup confirms the item still exists; expiry-only
    # revocation means rotating JWT_SECRET is the only way to invalidate
    # all outstanding signed links.
    try:
        item = media_index.get_item(message_id)
        if item is None:
            raise FIleNotFound
        return await media_streamer(request, message_id, item.secure_hash or "")
    except (FIleNotFound, InvalidHash) as exc:
        raise web.HTTPNotFound(text=getattr(exc, "message", "Not found"))

@routes.get(r"/{path:\S+}", allow_head=True)
async def stream_handler(request: web.Request):
    try:
        path = request.match_info["path"]
        # Current stream URLs are a single segment: {hash}{digits}.
        # Legacy links (generated before the compact format) look like
        # "{message_id}/{filename}?hash={hash}" — a slash IS expected there
        # and the else-branch below parses them. Only reject slash-paths that
        # do NOT start with the legacy "{digits}/" pattern, i.e. genuine named
        # routes that fell through to this catch-all.
        if '/' in path and not re.match(r'^\d+/', path):
            raise web.HTTPNotFound()
        if not re.search(r"\d", path):
            # No digits at all: cannot be a "{hash}{message_id}" or legacy
            # "{message_id}/{filename}" link — a named route that fell
            # through (e.g. /movies, /sitemap.xml). 404, not AttributeError.
            raise web.HTTPNotFound()
        # Hash is everything before the trailing digit run (message_id).
        # File unique_ids can be 6, 15, 16+ chars — accept any hash
        # ending with a non-digit char followed by the numeric message_id.
        match = re.search(r"^([A-Za-z0-9_-]*[A-Za-z_-])(\d+)$", path)
        if match:
            secure_hash = match.group(1)
            message_id = int(match.group(2))
        else:
            message_id = int(re.search(r"(\d+)(?:\/\S+)?", path).group(1))
            secure_hash = request.rel_url.query.get("hash")
        return await media_streamer(request, message_id, secure_hash)
    except InvalidHash as e:
        raise web.HTTPForbidden(text=e.message)
    except FIleNotFound as e:
        raise web.HTTPNotFound(text=e.message)
    except web.HTTPException:
        # We raised this ourselves with a deliberate status code (e.g. 503
        # for a truncated skeleton fetch). Let aiohttp propagate it instead
        # of re-wrapping as 500.
        raise
    except (AttributeError, BadStatusLine, ConnectionResetError):
        return web.HTTPInternalServerError(text="A server error occurred.")
    except Exception as e:
        logging.exception("Unhandled server error")
        raise web.HTTPInternalServerError(text="A server error occurred.")

class_cache = weakref.WeakKeyDictionary()


def _client_indexes(preferred: int | None = None) -> list[int]:
    now = time.time()
    active = []
    cooled = []
    for index in sorted(multi_clients):
        until = _client_cooldowns.get(index, 0)
        if until <= now:
            _client_cooldowns.pop(index, None)
            active.append(index)
        else:
            cooled.append(index)
    pool = active or cooled
    pool.sort(key=lambda idx: (work_loads.get(idx, 0), idx))
    if preferred in pool:
        pool.remove(preferred)
        pool.insert(0, preferred)
    return pool


def _mark_client_cooldown(index: int, reason: str) -> None:
    if _CLIENT_COOLDOWN_SECONDS <= 0:
        return
    _client_cooldowns[index] = time.time() + _CLIENT_COOLDOWN_SECONDS
    logging.warning(
        "stream client %s on cooldown for %.1fs: %s",
        index,
        _CLIENT_COOLDOWN_SECONDS,
        reason,
    )


def _streamer_for_index(index: int):
    client = multi_clients[index]
    if client in class_cache:
        tg_connect = class_cache[client]
        logging.debug(f"Using cached ByteStreamer object for client {index}")
    else:
        logging.debug(f"Creating new ByteStreamer object for client {index}")
        tg_connect = utils.ByteStreamer(client)
        class_cache[client] = tg_connect
    return client, tg_connect


async def _file_for_index(index: int, message_id: int, secure_hash: str):
    client, tg_connect = _streamer_for_index(index)
    file_id = await tg_connect.get_file_properties(message_id)
    item = media_index.get_item(message_id)
    catalogued_hash = getattr(item, "secure_hash", "") if item else ""
    if not matches_secure_hash(
        file_id.unique_id,
        secure_hash,
        catalogued_hash=catalogued_hash,
    ):
        logging.debug(f"Invalid hash for message with ID {message_id}")
        raise InvalidHash
    return client, tg_connect, file_id


async def _resolve_file(message_id: int, secure_hash: str):
    last_missing = None
    for index in _client_indexes():
        try:
            client, tg_connect, file_id = await _file_for_index(index, message_id, secure_hash)
            return index, client, tg_connect, file_id
        except FIleNotFound as exc:
            last_missing = exc
            logging.warning("client %s cannot resolve msg %d", index, message_id)
    if last_missing is not None:
        if Var.IS_LEADER:
            await media_index.confirm_and_remove_missing(StreamBot, Var.BIN_CHANNEL, message_id)
        else:
            # Replicas are read-only against the catalogue: the leader's
            # reconciliation sweep removes confirmed-missing rows.
            logging.info("stream: msg %d missing; catalogue cleanup left to leader (ROLE=replica)", message_id)
        raise last_missing
    raise FIleNotFound


async def _choose_stream_client(
    message_id: int,
    secure_hash: str,
    *,
    preferred_index: int,
):
    last_exc = None
    for candidate_index in _client_indexes(preferred_index):
        try:
            client, tg_connect, file_id = await _file_for_index(
                candidate_index,
                message_id,
                secure_hash,
            )
            await tg_connect.generate_media_session(client, file_id)
            if candidate_index != preferred_index:
                logging.info(
                    "stream fallback selected client %s for msg %d after client %s",
                    candidate_index,
                    message_id,
                    preferred_index,
                )
            return candidate_index, client, tg_connect, file_id
        except MediaSessionUnavailable as exc:
            last_exc = exc
            _mark_client_cooldown(candidate_index, str(exc))
        except FIleNotFound:
            logging.warning("fallback client %s cannot resolve msg %d", candidate_index, message_id)
    raise MediaSessionUnavailable("all stream clients failed") from last_exc


async def _fetch_skeleton_with_fallback(
    kind: str,
    message_id: int,
    secure_hash: str,
    file_size: int,
    preferred_index: int,
):
    last_exc = None
    for candidate_index in _client_indexes(preferred_index):
        try:
            _, tg_connect, file_id = await _file_for_index(
                candidate_index,
                message_id,
                secure_hash,
            )
            if kind == "head":
                return await skeleton_cache.get_or_fetch_head(
                    message_id, file_size, tg_connect, file_id, candidate_index
                )
            return await skeleton_cache.get_or_fetch_tail(
                message_id, file_size, tg_connect, file_id, candidate_index
            )
        except (MediaSessionUnavailable, skeleton_cache.SkeletonFetchError) as exc:
            last_exc = exc
            _mark_client_cooldown(candidate_index, f"skeleton {kind}: {exc}")
        except FIleNotFound:
            logging.warning(
                "fallback client %s cannot resolve msg %d for skeleton %s",
                candidate_index,
                message_id,
                kind,
            )
    if isinstance(last_exc, skeleton_cache.SkeletonFetchError):
        raise last_exc
    raise MediaSessionUnavailable(f"all stream clients failed fetching skeleton {kind}") from last_exc

async def media_streamer(request: web.Request, message_id: int, secure_hash: str):
    global _total_active   # declared here so it's valid for the increment below
    index, faster_client, tg_connect, file_id = await _resolve_file(message_id, secure_hash)

    if Var.MULTI_CLIENT:
        logging.info(f"Client {index} is now serving {request.remote}")

    file_size = file_id.file_size

    range_header = "Range" in request.headers
    try:
        http_range = request.http_range
    except ValueError:
        raise _range_not_satisfiable(file_size)
    from_bytes, until_bytes = _normalise_http_range(
        http_range,
        file_size,
        range_header=range_header,
    )
    download_request = is_download_query(request.rel_url.query)

    # VLC tracking — verify token from ?vt= and fire async CW/WH updates.
    # Debounce check runs BEFORE create_task to avoid spawning tasks that
    # would immediately exit (VLC sends one Range request per ~6s buffer).
    _vt = request.rel_url.query.get("vt", "")
    if _vt and file_size > 0:
        _uid = _vlc_verify(_vt, message_id)
        if _uid:
            _pct = from_bytes / file_size
            _action = _vlc_should_track(_uid, message_id, _pct, time.time())
            if _action:
                asyncio.create_task(
                    _vlc_track(_uid, message_id, from_bytes, file_size, _action)
                )

    mime_type = file_id.mime_type
    file_name = file_id.file_name
    disposition = "attachment"
    if mime_type:
        if not file_name:
            try:
                file_name = f"{secrets.token_hex(2)}.{mime_type.split('/')[1]}"
            except (IndexError, AttributeError):
                file_name = f"{secrets.token_hex(2)}.unknown"
    else:
        if file_name:
            mime_type = mimetypes.guess_type(file_id.file_name)[0] or "application/octet-stream"
        else:
            mime_type = "application/octet-stream"
            file_name = f"{secrets.token_hex(2)}.unknown"
    if not download_request and ("video/" in mime_type or "audio/" in mime_type or mime_type == "application/pdf"):
        disposition = "inline"

    common_headers = {
        "Content-Type": f"{mime_type}",
        "Content-Disposition": _content_disposition(disposition, file_name),
        "Accept-Ranges": "bytes",
    }

    def _range_headers(start: int = from_bytes, end: int = until_bytes) -> dict[str, str]:
        return {
            "Content-Range": f"bytes {start}-{end}/{file_size}",
            "Content-Length": str(max(0, end - start + 1)),
        }

    if request.method == "HEAD":
        content_length = max(0, until_bytes - from_bytes + 1)
        headers = {
            **common_headers,
            "Content-Length": str(content_length),
        }
        if range_header:
            headers["Content-Range"] = f"bytes {from_bytes}-{until_bytes}/{file_size}"
        return web.Response(
            status=206 if range_header else 200,
            headers=headers,
        )

    if file_size <= 0:
        return web.Response(
            status=200,
            body=b"",
            headers={**common_headers, "Content-Length": "0"},
        )

    # Fast path: if the requested range fits entirely inside the cached file
    # header or tail, serve from memory and skip the Telegram round-trip.
    # ffmpeg hits these regions on every seek (MKV header + Cues block) so
    # this turns N round-trips into 1 per file.
    #
    # SkeletonFetchError means yield_file timed out mid-stream and we'd be
    # caching truncated bytes — surface a 503 so the ffmpeg side reconnects
    # rather than serving a Content-Range that overpromises the body length.
    cached_body = None
    try:
        if until_bytes <= skeleton_cache.head_limit(file_size):
            cached_body = skeleton_cache.serve_head(message_id, from_bytes, until_bytes)
            if cached_body is None:
                head = await _fetch_skeleton_with_fallback(
                    "head",
                    message_id,
                    secure_hash,
                    file_size,
                    index,
                )
                cached_body = head[from_bytes : until_bytes + 1]
        elif from_bytes >= skeleton_cache.tail_floor(file_size):
            cached_body = skeleton_cache.serve_tail(message_id, from_bytes, until_bytes)
            if cached_body is None:
                tail = await _fetch_skeleton_with_fallback(
                    "tail",
                    message_id,
                    secure_hash,
                    file_size,
                    index,
                )
                t_start = file_size - len(tail)
                cached_body = tail[from_bytes - t_start : until_bytes - t_start + 1]
    except skeleton_cache.SkeletonFetchError as exc:
        logging.warning("skeleton fetch failed for msg %d: %s", message_id, exc)
        raise web.HTTPServiceUnavailable(text="skeleton fetch incomplete; retry")
    except MediaSessionUnavailable as exc:
        logging.warning("skeleton fetch has no available client for msg %d: %s", message_id, exc)
        raise web.HTTPServiceUnavailable(
            text="media session unavailable; retry",
            headers={"Retry-After": "5"},
        )

    if cached_body is not None:
        status = 206 if range_header else 200
        headers = {**common_headers, "Content-Length": str(len(cached_body))}
        if status == 206:
            headers["Content-Range"] = f"bytes {from_bytes}-{until_bytes}/{file_size}"
        return web.Response(
            status=status,
            body=cached_body,
            headers=headers,
        )

    # For a full-file GET (no Range header, from_bytes=0): serve only the
    # skeleton HEAD (first 2 MB) as a 206 partial response showing the real
    # Content-Range. This prevents streaming 200-300 sequential GetFile calls
    # to Telegram (which Telegram drops), while giving ffprobe/ffmpeg enough
    # bytes to identify the container format. They will then make targeted
    # Range requests for the MOOV/Cues block (served from the tail cache) and
    # the actual seek position — no full-file stream required.
    # The bounded head response exists for ffprobe/ffmpeg to identify media
    # containers without reading a whole video. Browser PDF viewers may begin
    # with a plain GET and require a complete document, so never apply this
    # media-probe optimisation to PDFs or other documents.
    if (
        (mime_type.startswith("video/") or mime_type.startswith("audio/"))
        and _should_serve_probe_head(
        download_request=download_request,
        range_header=range_header,
        from_bytes=from_bytes,
        file_size=file_size,
        )
    ):
        try:
            head = await _fetch_skeleton_with_fallback(
                "head",
                message_id,
                secure_hash,
                file_size,
                index,
            )
        except skeleton_cache.SkeletonFetchError as exc:
            logging.warning("skeleton head fetch failed for msg %d: %s", message_id, exc)
            raise web.HTTPServiceUnavailable(text="skeleton fetch incomplete; retry")
        except MediaSessionUnavailable as exc:
            logging.warning("skeleton head has no available client for msg %d: %s", message_id, exc)
            raise web.HTTPServiceUnavailable(
                text="media session unavailable; retry",
                headers={"Retry-After": "5"},
            )
        head_end = len(head) - 1
        return web.Response(
            status=206,
            body=head,
            headers={
                **common_headers,
                **_range_headers(0, head_end),
            },
        )

    # Rate limit: only actual Telegram GetFile calls count.
    # Skeleton cache hits (served above) are memory-only and exempt.
    # Increment immediately after check — no await between check and increment
    # to close the asyncio race window (Finding 1).
    client_ip = _real_ip(request)
    is_loopback = client_ip in _LOOPBACK   # HLS ffmpeg self-fetches: skip per-IP limit
    if _total_active >= _MAX_STREAMS_TOTAL:
        raise web.HTTPServiceUnavailable(
            text="Server is at stream capacity. Try again shortly.",
            headers={"Retry-After": "10"},
        )
    if not is_loopback and _ip_active.get(client_ip, 0) >= _MAX_STREAMS_PER_IP:
        raise web.HTTPTooManyRequests(
            text="Too many concurrent streams from this IP.",
            headers={"Retry-After": "5", "X-RateLimit-Limit": str(_MAX_STREAMS_PER_IP)},
        )
    # Increment BEFORE any further await so no other coroutine can slip through
    # the same check window. The paired release must survive ANY exception
    # from _choose_stream_client (FloodWait, AuthBytesInvalid, …), not just
    # MediaSessionUnavailable — otherwise _MAX_STREAMS_TOTAL slots wedge
    # permanently and the server 503s until restart.
    _total_active += 1
    if not is_loopback:
        _ip_active[client_ip] = _ip_active.get(client_ip, 0) + 1
    try:
        index, faster_client, tg_connect, file_id = await _choose_stream_client(
            message_id,
            secure_hash,
            preferred_index=index,
        )
    except MediaSessionUnavailable as exc:
        _release_stream_slot(client_ip)
        logging.warning(
            "media session unavailable before streaming msg %d: %s",
            message_id,
            exc,
        )
        raise web.HTTPServiceUnavailable(
            text="media session unavailable; retry",
            headers={"Retry-After": "5"},
        )
    except BaseException:
        _release_stream_slot(client_ip)
        raise

    req_length = until_bytes - from_bytes + 1
    new_chunk_size = utils.chunk_size(req_length)
    offset = utils.offset_fix(from_bytes, new_chunk_size)
    first_part_cut = from_bytes - offset
    last_part_cut = (until_bytes % new_chunk_size) + 1
    # Count chunks by start/end chunk index, not by ceil(req_length/chunk).
    # The latter form ignores first_part_cut, so a Range starting mid-chunk
    # (e.g. ffmpeg seeking to moov-at-end at byte 213268712 inside a 1 MB
    # chunk grid) is short by one chunk — yield_file then closes the stream
    # before delivering the trailing bytes the Content-Range header claimed,
    # and ffmpeg hits AVERROR_EOF mid-moov-parse. Counting chunks by index
    # always covers [from_bytes, until_bytes] exactly.
    part_count = (until_bytes // new_chunk_size) - (from_bytes // new_chunk_size) + 1

    async def _body():
        """Stream yield_file with cleanup owned by THIS generator.

        - TelegramStreamTruncated (GetFile retries exhausted): the DC or this
          client's session is down. Headers are already sent, so this response
          can only end short — a visible error for the player. Mark the client
          for cooldown so the NEXT request fails over, then close our own
          generator chain synchronously: aiohttp's payload error path abandons
          async generators without closing them, which would otherwise leave
          the stream slot occupied until GC.
        """
        inner = tg_connect.yield_file(
            file_id, index, offset, first_part_cut, last_part_cut, part_count, new_chunk_size
        )
        try:
            async for chunk in inner:
                yield chunk
        except TelegramStreamTruncated as exc:
            # Mark the client for cooldown so the NEXT request fails over,
            # then end the body NORMALLY (StopAsyncIteration). Re-raising
            # would propagate into aiohttp's payload write, which abandons
            # the generator chain without closing it — the stream slot then
            # frees only at GC. A clean short body is the same visible
            # outcome for the player (Content-Length overpromised → network
            # error) without leaking the slot.
            _mark_client_cooldown(index, str(exc))
            return
        finally:
            # Unwind yield_file's own try/finally (work_loads decrement,
            # cdn session stop) even when aiohttp abandons us mid-error.
            try:
                await inner.aclose()
            except Exception:
                pass

    body = _rate_limited_body(_body(), client_ip)

    status = 206 if range_header else 200
    response_headers = dict(common_headers)
    if status == 206:
        response_headers.update(_range_headers())
    else:
        response_headers["Content-Length"] = str(file_size)

    return_resp = web.Response(
        status=status,
        body=body,
        headers=response_headers,
    )

    return return_resp
