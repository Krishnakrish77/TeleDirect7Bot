"""
Media hub routes.

GET /                  → React media hub
GET /tag/{name}        → back-compat shortcut → redirects into / with ?tag=...
GET /thumb/{hash}{id}.jpg → poster image (Telegram-generated video thumb)

HTMX requests (HX-Request: true) receive just the grid fragment so any
filter change (search, year, quality, sort, tag click) can swap content
without a full reload. Non-HTMX requests get the full templated page.
"""

from __future__ import annotations

import asyncio
import json
import logging
import math
import os
import re
import struct
import zlib
from pathlib import Path
from typing import List, Optional
from urllib.parse import urlencode

from aiohttp import web
from jinja2 import Environment, FileSystemLoader, select_autoescape

from main import StreamBot
from main.utils import hls, media_index, thumb_cache, rec_engine, trending, share_meta
from main.utils.user_auth import get_user
from main.utils.hub_query import HubItem
from main.utils.human_readable import humanbytes
from main.vars import Var


routes = web.RouteTableDef()


# --- Leader → replica catalogue-refresh hook -------------------------------
#
# The leader indexes new uploads and writes through to Mongo; replicas load
# the catalogue only at boot, so a fresh link round-robined onto a replica
# 404'd until restart. The leader now nudges every replica after a successful
# index; the replica answers by pulling the new rows from Mongo itself
# (load_since), so the hook carries no payload and a dropped/raced hook
# self-heals on the next nudge or periodic refresh.


def _catalogue_refresh_signature(nonce: str) -> str:
    import hashlib
    import hmac as _hmac
    return _hmac.new(
        Var.JWT_SECRET.encode(), f"catalogue-refresh:{nonce}".encode(), hashlib.sha256,
    ).hexdigest()[:32]


@routes.post("/internal/catalogue-refresh")
async def internal_catalogue_refresh(request: web.Request) -> web.Response:
    import hmac as _hmac

    if Var.IS_LEADER:
        return web.json_response({"error": "leader does not accept catalogue hooks"}, status=404)
    nonce = request.headers.get("X-Refresh-Nonce", "")
    given = request.headers.get("X-Refresh-Signature", "")
    if not nonce or not given:
        return web.json_response({"error": "missing signature"}, status=401)
    expected = _catalogue_refresh_signature(nonce)
    if not _hmac.compare_digest(expected, given):
        logging.warning("catalogue-refresh hook: bad signature (nonce=%.8s…)", nonce)
        return web.json_response({"error": "invalid signature"}, status=403)

    # Run in-task: the fetch is one bounded Mongo query; the caller (leader)
    # treats this as best-effort and never blocks playback on it.
    added = await media_index.refresh_from_store()
    if added:
        logging.info("catalogue-refresh hook: +%d item(s)", added)
    return web.json_response({"ok": True, "added": added})


_TEMPLATE_DIR = Path(__file__).resolve().parent.parent / "template"
_env = Environment(
    loader=FileSystemLoader(str(_TEMPLATE_DIR)),
    autoescape=select_autoescape(["html"]),
    enable_async=True,
)


def _fmt_duration(seconds: int) -> str:
    if seconds <= 0:
        return ""
    h, rem = divmod(seconds, 3600)
    m, s = divmod(rem, 60)
    if h:
        return f"{h}:{m:02d}:{s:02d}"
    return f"{m}:{s:02d}"


def _episode_label(item: HubItem) -> str:
    if item.season is not None and item.episode is not None:
        end = f"-E{item.episode_end:02d}" if item.episode_end else ""
        return f"S{item.season:02d}E{item.episode:02d}{end}"
    if item.episode is not None:
        end = f"-{item.episode_end}" if item.episode_end else ""
        return f"Episode {item.episode}{end}"
    return ""


def _looks_like_episode_release_title(item: HubItem, title: str) -> bool:
    if not title:
        return False
    normalized = re.sub(r"[\s._-]+", " ", title).strip().lower()
    series = re.sub(r"[\s._-]+", " ", item.series_title or "").strip().lower()
    if series and normalized == series:
        return True
    if item.season is not None and item.episode is not None:
        season = int(item.season)
        episode = int(item.episode)
        patterns = (
            rf"\bs0?{season}\s*e0?{episode}\b",
            rf"\bs0?{season}\s*ep0?{episode}\b",
            rf"\b0?{season}x0?{episode}\b",
            rf"\bseason\s*0?{season}\s*episode\s*0?{episode}\b",
        )
        return any(re.search(pattern, normalized, re.IGNORECASE) for pattern in patterns)
    if item.episode is not None:
        episode = int(item.episode)
        return bool(re.search(rf"\b(?:episode|ep)\s*0?{episode}\b", normalized, re.IGNORECASE))
    return False


def _new_episode_display_title(item: HubItem, label: str) -> str:
    if item.episode_title:
        return item.episode_title
    title = (item.title or item.file_name or "").strip()
    if label and _looks_like_episode_release_title(item, title):
        return ""
    return title


_env.filters["humansize"] = lambda b: humanbytes(b) if b else ""
_env.filters["duration"] = lambda s: _fmt_duration(int(s)) if s else ""
from main.utils.codec_probe import _clean_music_tag as _cmt
_env.filters["clean_music_tag"] = lambda s: _cmt(s) if s else s
import re as _re
_env.filters["artist_slug"] = lambda s: _re.sub(r"[^a-z0-9]+", "-", (s or "").lower()).strip("-")
_env.filters["primary_artist_slug"] = lambda s: media_index._artist_slug(media_index._primary_artist(s or ""))
_env.filters["artist_credits"] = lambda s: [(media_index._artist_slug(a), a) for a in media_index._artist_credits(s or "")]
_env.filters["person_slug"] = lambda s: media_index._person_slug(s or "")
_env.filters["director_credits"] = lambda s: [(media_index._person_slug(n), n) for n in media_index._director_credits(s or "")]
_env.globals["episode_label"] = _episode_label
_env.globals["new_episode_display_title"] = _new_episode_display_title
_env.globals["bot_username"] = Var.BOT_USERNAME
_env.globals["Var"] = Var


SORT_OPTIONS = [
    ("newest",   "Newest first"),
    ("oldest",   "Oldest first"),
    ("title_az", "Title A–Z"),
    ("title_za", "Title Z–A"),
    ("largest",  "Largest first"),
]


def _is_htmx(request: web.Request) -> bool:
    return request.headers.get("HX-Request", "").lower() == "true"


def _is_boosted(request: web.Request) -> bool:
    """htmx boost navigation sends HX-Boosted:true; filter/search swaps don't.
    Boost requests need the full page (so hx-select='#main-content' finds it).
    Filter swaps can use the smaller grid/shelves fragment."""
    return request.headers.get("HX-Boosted", "").lower() == "true"


def _html(body: str, push_url: Optional[str] = None) -> web.Response:
    headers = {"Cache-Control": "no-cache, no-store, must-revalidate"}
    if push_url is not None:
        headers["HX-Push-Url"] = push_url
    return web.Response(
        text=body,
        content_type="text/html",
        charset="utf-8",
        headers=headers,
    )


# ── Render cache ──────────────────────────────────────────────────────────
# The catalogue is stored in memory and only changes when the bot forwards
# a new file or an admin prunes stale entries. Re-rendering the same Jinja2
# templates on every navigation request wastes ~300-500ms per hit.
# Cache rendered HTML for 30 seconds: fast enough to reflect new uploads
# without stale lag, while eliminating the render cost for repeated views.
import time as _time

_render_cache: dict = {}   # key → (html: str, expires: float)
_CACHE_TTL = 30.0          # seconds
# Keys derive from user-controlled query params (?q=<random>), so an entry
# cap is required: without one a crawler balloons RSS with rendered pages
# between catalogue mutations. Expired entries are dropped on read/set.
_RENDER_CACHE_MAX = int(os.environ.get("HUB_RENDER_CACHE_MAX", "128"))


def _cache_get(key: str):
    entry = _render_cache.get(key)
    if entry and entry[1] > _time.monotonic():
        return entry[0]
    if entry:
        _render_cache.pop(key, None)
    return None


def _cache_set(key: str, html: str):
    now = _time.monotonic()
    _render_cache[key] = (html, now + _CACHE_TTL)
    for k in [k for k, v in _render_cache.items() if v[1] <= now]:
        _render_cache.pop(k, None)
    while len(_render_cache) > _RENDER_CACHE_MAX:
        # Drop the oldest entry by expiry (insertion-ordered dict).
        oldest = next(iter(_render_cache))
        _render_cache.pop(oldest, None)


def invalidate_render_cache():
    """Call this after any catalogue mutation (new upload, prune, probe)."""
    _render_cache.clear()


def _canonical_url(params: dict, include_offset: bool = False) -> str:
    """Build a clean URL with only the active (non-default) filters set, so
    htmx's hx-push-url doesn't leave empty ?q=&year=&... query strings in
    the address bar when a filter gets cleared.

    ``include_offset`` is True only when rendering Load-More links: page-1
    of the hub is canonically ``/``, not ``/?offset=0``.
    """
    qs = {}
    if params.get("q"):
        qs["q"] = params["q"]
    if params.get("tag"):
        qs["tag"] = params["tag"]
    if params.get("year"):
        qs["year"] = params["year"]
    if params.get("quality"):
        qs["quality"] = params["quality"]
    if params.get("genre"):
        qs["genre"] = params["genre"]
    if params.get("view"):
        qs["view"] = params["view"]
    sort = params.get("sort") or "newest"
    if sort != "newest":
        qs["sort"] = sort
    if include_offset and params.get("offset"):
        qs["offset"] = params["offset"]
    return "/" if not qs else f"/?{urlencode(qs)}"


PAGE_SIZE = 24


def _parse_filters(request: web.Request) -> dict:
    q = (request.query.get("q") or "").strip()
    tag = (request.query.get("tag") or "").strip().lstrip("#").lower()
    quality = (request.query.get("quality") or "").strip()
    genre = (request.query.get("genre") or "").strip()
    year_raw = request.query.get("year") or ""
    try:
        year = int(year_raw) if year_raw else None
    except ValueError:
        year = None
    sort = (request.query.get("sort") or "newest").strip()
    if sort not in {opt[0] for opt in SORT_OPTIONS}:
        sort = "newest"
    try:
        offset = max(0, int(request.query.get("offset") or 0))
    except ValueError:
        offset = 0
    view = (request.query.get("view") or "").strip().lower()
    # "list" bypasses the shelf view and shows a flat newest-first grid
    # without filtering by type — used by the "Recently added" See all link.
    if view not in {"movies", "series", "list", "music", ""}:
        view = ""
    return dict(
        q=q, tag=tag, quality=quality, genre=genre, year=year, sort=sort,
        offset=offset, view=view,
    )


async def _render_grid(items: List,
                       next_offset: Optional[int],
                       empty_text: str,
                       params: dict) -> str:
    tpl = _env.get_template("_grid.html")
    next_url = None
    if next_offset is not None:
        next_url = _canonical_url({**params, "offset": next_offset}, include_offset=True)
    return await tpl.render_async(
        items=items, next_url=next_url, empty_text=empty_text,
        params=params,
    )


async def _render_shelves(shelves: List[dict], params: dict) -> str:
    cache_key = "shelves:" + repr(sorted(params.items()))
    cached = _cache_get(cache_key)
    if cached:
        return cached
    tpl = _env.get_template("_shelves.html")
    html = await tpl.render_async(shelves=shelves, params=params)
    _cache_set(cache_key, html)
    return html


async def _render_page(items: List,
                       next_offset: Optional[int],
                       empty_text: str,
                       params: dict,
                       shelves: Optional[List[dict]] = None,
                       heroes: Optional[List] = None) -> str:
    cache_key = "page:" + repr(sorted(params.items()))
    cached = _cache_get(cache_key)
    if cached:
        return cached
    tpl = _env.get_template("hub.html")
    next_url = None
    if next_offset is not None:
        next_url = _canonical_url({**params, "offset": next_offset}, include_offset=True)
    html = await tpl.render_async(
        items=items,
        shelves=shelves,
        heroes=heroes,
        next_url=next_url,
        empty_text=empty_text,
        params=params,
        years=media_index.distinct_years(),
        qualities=media_index.distinct_qualities(),
        genres=media_index.distinct_genres(),
        tag_cloud=media_index.tag_cloud(),
        sort_options=SORT_OPTIONS,
        catalogue_size=media_index.size(),
    )
    _cache_set(cache_key, html)
    return html


def _empty_text(params: dict) -> str:
    bits = []
    if params["q"]:
        bits.append(f"matching '{params['q']}'")
    if params["year"]:
        bits.append(f"from {params['year']}")
    if params["quality"]:
        bits.append(params["quality"])
    if params["tag"]:
        bits.append(f"tagged #{params['tag']}")
    if params.get("genre"):
        bits.append(f"in {params['genre']}")
    if bits:
        return "No entries " + ", ".join(bits) + "."
    return "Nothing in the library yet — forward a video to the bot."


@routes.get("/")
async def hub_home(request: web.Request) -> web.Response:
    from main.server.spa_routes import _app_index_response
    return _app_index_response(request)

    params = _parse_filters(request)

    # Native form submissions (Enter key on the search box) bypass htmx and
    # produce dirty URLs like /?q=foo&year=&quality=&sort=newest because the
    # browser serializes every form input. Redirect full-page requests to
    # the canonical URL so the address bar stays clean. HTMX requests are
    # handled below via the HX-Push-Url header.
    if not _is_htmx(request):
        canonical = _canonical_url(params, include_offset=True)
        if request.rel_url.path_qs != canonical:
            raise web.HTTPFound(canonical)

    # No filters, default sort, page 1 → render the curated shelf view.
    # Anything else falls through to the flat grid + pagination.
    use_shelves = (
        not params["q"]
        and not params["tag"]
        and not params["year"]
        and not params["quality"]
        and not params["genre"]
        and not params["view"]
        and params["sort"] == "newest"
        and params["offset"] == 0
    )

    if use_shelves:
        shelves = media_index.shelves()
        heroes = media_index.pick_heroes()

        # Inject personalised recommendations for signed-in users.
        user = get_user(request)
        if user:
            try:
                rec_items = await asyncio.wait_for(
                    rec_engine.get_recommendations(int(user["sub"])),
                    timeout=12.0,
                )
                if rec_items:
                    # Parallel list so _shelves.html uses loop.index0 to get
                    # dismiss data per card. Uses poster_item for group cards
                    # (SeriesGroup/MovieGroup have no direct tmdb_id attribute).
                    rec_meta = []
                    for card in rec_items:
                        tid  = getattr(card, "tmdb_id", None)
                        skey = getattr(card, "series_key", "")
                        if tid is None:
                            poster = getattr(card, "poster_item", None)
                            if poster:
                                tid  = getattr(poster, "tmdb_id", None)
                                skey = getattr(poster, "series_key", "")
                        rec_meta.append(
                            {"tmdb_id": tid, "kind": "tv" if skey else "movie"}
                            if tid else None
                        )
                    shelves = [
                        {"name": "Recommended for you", "items": rec_items,
                         "link": None, "total": len(rec_items),
                         "dismissable": True, "rec_meta": rec_meta},
                    ] + list(shelves)
            except asyncio.TimeoutError:
                logging.warning("hub: rec_engine timed out, skipping shelf")
            except Exception:
                logging.exception("hub: rec_engine failed, skipping shelf")

        # Trending shelf — catalogue matches from TMDB trending + popular.
        # Runs for all users (no auth required). Skipped if < MIN_SHELF_ITEMS match.
        try:
            tr = await asyncio.wait_for(trending.get_trending(), timeout=10.0)
            tr_items = tr.get("in_library", [])
            if len(tr_items) >= trending._MIN_SHELF_ITEMS:
                shelves = list(shelves) + [
                    {"name": "Trending", "items": tr_items,
                     "link": None, "total": len(tr_items)},
                ]
        except asyncio.TimeoutError:
            logging.warning("hub: trending timed out, skipping shelf")
        except Exception:
            logging.exception("hub: trending failed, skipping shelf")

        if _is_htmx(request) and not _is_boosted(request):
            # Filter/search swap: return the shelves fragment only (small, fast).
            # Boost navigation needs the full page so hx-select="#main-content"
            # can find its target — fall through to _render_page below.
            return _html(
                await _render_shelves(shelves, params),
                push_url=_canonical_url(params, include_offset=True),
            )
        empty = _empty_text(params)
        return _html(
            await _render_page([], None, empty, params,
                               shelves=shelves, heroes=heroes),
        )

    items, total = media_index.query_grouped(
        q=params["q"], year=params["year"], quality=params["quality"],
        tag=params["tag"], genre=params["genre"],
        sort=params["sort"], view=params["view"],
        offset=params["offset"], limit=PAGE_SIZE,
    )
    next_offset = params["offset"] + PAGE_SIZE
    if next_offset >= total:
        next_offset = None
    empty = _empty_text(params)

    if _is_htmx(request) and not _is_boosted(request):
        return _html(
            await _render_grid(items, next_offset, empty, params),
            push_url=_canonical_url(params, include_offset=True),
        )

    return _html(await _render_page(items, next_offset, empty, params))


@routes.get("/tag/{name}")
async def hub_tag(request: web.Request) -> web.Response:
    """Back-compat shortcut: /tag/foo redirects to /?tag=foo so the unified
    page picks it up with all filters available."""
    name = request.match_info["name"]
    raise web.HTTPFound(f"/?tag={name}")


# Tiny inline SVG favicon. Without this every page logs a 500 because the
# default catch-all /{path:\S+} stream-handler tries to parse "favicon.ico"
# as a BIN message id. Serving an actual icon — even a minimal one — is
# nicer than the 204 we'd otherwise need to swallow the request.
_FAVICON_SVG = (
    # Proportions: 43% W, 48% H, +3.5% right optical shift, rounded stroke corners.
    # Vertices on 64×64: sx=13.8, sy=15.4, cx=34.2, cy=31.4
    b'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">'
    b'<rect width="64" height="64" rx="14" fill="#f97316"/>'
    b'<polygon points="20,16 48,31 20,47"'
    b' fill="white" stroke="white" stroke-width="4"'
    b' stroke-linejoin="round" stroke-linecap="round"/>'
    b'</svg>'
)


def _make_icon_png(size: int) -> bytes:
    """Generate a maskable PNG icon: orange bg (#f97316) + white play triangle.

    Proportions based on design analysis of YouTube/Plex/Spotify icons:
    - 43% width, 48% height coverage (slightly taller than wide — standard play button)
    - +3.5% horizontal optical shift right: play triangles look left-heavy at
      geometric centre; all major streaming icons nudge the triangle rightward
    - +1% vertical optical lift
    - Rounded corners via SDF contraction (corner_r = 2% of size ≈ 4 px)
    - Anti-aliased edges via 1.5 px SDF blend band — no hard pixel steps
    - Content sits well inside the 80% maskable safe zone
    """
    bg = (249, 115, 22)   # #f97316 orange
    fg = (255, 255, 255)  # white

    sx = size * 0.215          # half of 43% width coverage
    sy = size * 0.24           # half of 48% height coverage
    cx = size * (0.50 + 0.035) # +3.5% optical right shift
    cy = size * (0.50 - 0.010) # +1%  optical upward lift

    tx0, ty0 = cx - sx, cy - sy   # top-left vertex
    tx1, ty1 = cx - sx, cy + sy   # bottom-left vertex
    tx2, ty2 = cx + sx, cy        # right apex

    corner_r = size * 0.020   # rounded-corner radius ≈ 4 px on 192 px icon
    smooth   = 1.5            # anti-alias blend width (pixels)

    def _tri_sdf(px: float, py: float) -> float:
        """Inigo Quilez triangle SDF — negative inside, positive outside."""
        def dot2(ax: float, ay: float) -> float:
            return ax * ax + ay * ay
        def clamp01(v: float) -> float:
            return 0.0 if v < 0.0 else (1.0 if v > 1.0 else v)

        e0x, e0y = tx1 - tx0, ty1 - ty0
        e1x, e1y = tx2 - tx1, ty2 - ty1
        e2x, e2y = tx0 - tx2, ty0 - ty2
        v0x, v0y = px - tx0, py - ty0
        v1x, v1y = px - tx1, py - ty1
        v2x, v2y = px - tx2, py - ty2

        d2e0 = dot2(e0x, e0y); t0 = clamp01((v0x*e0x + v0y*e0y)/d2e0) if d2e0 else 0.0
        d2e1 = dot2(e1x, e1y); t1 = clamp01((v1x*e1x + v1y*e1y)/d2e1) if d2e1 else 0.0
        d2e2 = dot2(e2x, e2y); t2 = clamp01((v2x*e2x + v2y*e2y)/d2e2) if d2e2 else 0.0

        pq0x, pq0y = v0x - e0x*t0, v0y - e0y*t0
        pq1x, pq1y = v1x - e1x*t1, v1y - e1y*t1
        pq2x, pq2y = v2x - e2x*t2, v2y - e2y*t2

        s = 1.0 if (e0x*e2y - e0y*e2x) >= 0 else -1.0
        inside = (
            s*(v0x*e0y - v0y*e0x) >= 0 and
            s*(v1x*e1y - v1y*e1x) >= 0 and
            s*(v2x*e2y - v2y*e2x) >= 0
        )
        d = math.sqrt(min(dot2(pq0x,pq0y), dot2(pq1x,pq1y), dot2(pq2x,pq2y)))
        return -d if inside else d

    rows = bytearray()
    for y in range(size):
        rows.append(0)  # PNG filter byte per row
        for x in range(size):
            d = _tri_sdf(x + 0.5, y + 0.5) - corner_r   # round corners inward
            if d < -smooth:
                rows.extend(fg)
            elif d < smooth:
                t = (d + smooth) / (2.0 * smooth)        # 0 = white, 1 = orange
                rows.extend(int(fg[i]*(1-t) + bg[i]*t) for i in range(3))
            else:
                rows.extend(bg)

    def _chunk(tag: bytes, data: bytes) -> bytes:
        crc = zlib.crc32(tag + data) & 0xFFFFFFFF
        return struct.pack(">I", len(data)) + tag + data + struct.pack(">I", crc)

    return (
        b"\x89PNG\r\n\x1a\n"
        + _chunk(b"IHDR", struct.pack(">IIBBBBB", size, size, 8, 2, 0, 0, 0))
        + _chunk(b"IDAT", zlib.compress(bytes(rows), 6))
        + _chunk(b"IEND", b"")
    )


# Pre-generate once at startup.
_ICON_192  = _make_icon_png(192)
_ICON_512  = _make_icon_png(512)
_ICON_180  = _make_icon_png(180)   # apple-touch-icon

# Content-hash of the 192px icon used as a URL version suffix so that
# every browser that has the old icon cached will automatically fetch the
# new one when the manifest references the new URL.  Truncated to 8 hex
# chars — enough to bust caches without ugly URLs.
import hashlib as _hashlib
_ICON_VER = _hashlib.md5(_ICON_192).hexdigest()[:8]

_MANIFEST_JSON = json.dumps({
    "name": "TeleDirect",
    "short_name": "TeleDirect",
    "description": "Your personal media streaming hub",
    "id": "/",
    "start_url": "/",
    "scope": "/",
    "display": "standalone",
    # orientation intentionally omitted: "any" ignores system portrait lock
    # (Chromium bug 40880635); "portrait" blocks landscape even in fullscreen.
    # Omitting lets the OS manage orientation during browsing while the
    # fullscreenchange JS handler below locks landscape on Android when needed.
    "background_color": "#0b0c0e",
    "theme_color": "#0b0c0e",
    "lang": "en",
    "icons": [
        {"src": "/favicon.svg",                   "sizes": "any",     "type": "image/svg+xml", "purpose": "any"},
        {"src": f"/icon-192.{_ICON_VER}.png",     "sizes": "192x192", "type": "image/png",     "purpose": "maskable"},
        {"src": f"/icon-512.{_ICON_VER}.png",     "sizes": "512x512", "type": "image/png",     "purpose": "maskable"},
    ],
    "categories": ["entertainment"],
}, separators=(",", ":"))


@routes.get("/manifest.json")
async def pwa_manifest(_request: web.Request) -> web.Response:
    return web.Response(
        text=_MANIFEST_JSON,
        content_type="application/manifest+json",
        headers={"Cache-Control": "no-cache"},   # always fetch latest manifest
    )


# Versioned icon routes — URL contains content hash so browsers bust cache
# automatically when icons change.  Cache for 1 year (immutable by URL).
@routes.get(r"/icon-192.{ver}.png")
async def icon_192(_request: web.Request) -> web.Response:
    return web.Response(body=_ICON_192, content_type="image/png",
                        headers={"Cache-Control": "public, max-age=31536000, immutable"})


@routes.get(r"/icon-512.{ver}.png")
async def icon_512(_request: web.Request) -> web.Response:
    return web.Response(body=_ICON_512, content_type="image/png",
                        headers={"Cache-Control": "public, max-age=31536000, immutable"})


# Legacy unversioned routes — redirect to current versioned URL so old
# bookmarks / cached manifests still resolve.
@routes.get("/icon-192.png")
async def icon_192_legacy(_request: web.Request) -> web.Response:
    raise web.HTTPFound(f"/icon-192.{_ICON_VER}.png")


@routes.get("/icon-512.png")
async def icon_512_legacy(_request: web.Request) -> web.Response:
    raise web.HTTPFound(f"/icon-512.{_ICON_VER}.png")


@routes.get("/apple-touch-icon.png")
async def apple_touch_icon(_request: web.Request) -> web.Response:
    return web.Response(body=_ICON_180, content_type="image/png",
                        headers={"Cache-Control": "public, max-age=31536000, immutable"})


@routes.get("/favicon.ico")
@routes.get("/favicon.svg")
async def favicon(_request: web.Request) -> web.Response:
    return web.Response(
        body=_FAVICON_SVG,
        content_type="image/svg+xml",
        headers={"Cache-Control": "public, max-age=86400, immutable"},
    )


def _load_react_app_shell_assets(manifest_path: Path | None = None) -> list[str]:
    manifest_path = manifest_path or Path(__file__).resolve().parent / "static" / "app" / ".vite" / "manifest.json"
    try:
        manifest = json.loads(manifest_path.read_text())
    except (OSError, ValueError, TypeError):
        return []

    entry = manifest.get("index.html")
    if not isinstance(entry, dict):
        return []

    assets: list[str] = []

    def add_asset(value: object) -> None:
        if not isinstance(value, str) or not value:
            return
        asset = value if value.startswith("/") else f"/static/app/{value.lstrip('/')}"
        if asset not in assets:
            assets.append(asset)

    visited: set[str] = set()

    def add_chunk(chunk_key: str) -> None:
        if chunk_key in visited:
            return
        visited.add(chunk_key)
        chunk = manifest.get(chunk_key)
        if not isinstance(chunk, dict):
            return
        add_asset(chunk.get("file"))
        css_assets = chunk.get("css")
        if isinstance(css_assets, list):
            for asset in css_assets:
                add_asset(asset)
        for relation in ("imports", "dynamicImports"):
            related = chunk.get(relation)
            if isinstance(related, list):
                for related_key in related:
                    if isinstance(related_key, str):
                        add_chunk(related_key)

    add_chunk("index.html")
    return assets


_SW_SHELL = [
    "/",
    "/favicon.svg",
    *_load_react_app_shell_assets(),
]


def _cache_version() -> str:
    """Content hash of the precached shell — changes on every deploy.

    Drives the SW cache name (td-<hash>): a new deploy gets a fresh cache,
    the activate handler deletes the old one. Computing it per /sw.js
    request is fine (small files, no-cache header anyway) but a module
    one-liner cached by mtime avoids re-hashing on every fetch.
    """
    manifest = Path(__file__).resolve().parent / "static" / "app" / ".vite" / "manifest.json"
    try:
        import hashlib
        h = hashlib.sha256()
        h.update(manifest.read_bytes())
        # Chunk contents matter too (a redeploy rewrites them without
        # necessarily touching the manifest mtimes).
        static_root = manifest.parent.parent
        for asset in _load_react_app_shell_assets(manifest):
            p = static_root / asset.lstrip("/")
            if p.is_file():
                h.update(p.read_bytes())
        return h.hexdigest()[:12]
    except Exception:
        # Fall back to mtime so a broken manifest still rotates the cache.
        try:
            return f"m{int(manifest.stat().st_mtime)}"
        except Exception:
            return "dev"


_SW_JS = """\
/* TeleDirect service worker — network-first for navigation,
   cache-first for static assets, network-only for streams/API. */
/* Cache name is versioned per deploy (content hash of the shell) — a stale
   shell can no longer win after a redeploy. Hand-bumped names caused the
   "dead page under cached chrome" bug: same name across deploys kept old
   chunks winning over the new ones indefinitely. */
const CACHE = 'td-__CACHE_VERSION__';
const SHELL = __SHELL__;

self.addEventListener('install', e => {
  e.waitUntil(
    caches.open(CACHE).then(c =>
      Promise.allSettled(SHELL.map(u =>
        c.add(new Request(u, {cache: 'reload'}))
      ))
    ).then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', e => {
  e.waitUntil(
    caches.keys().then(keys =>
      Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k)))
    ).then(() =>
      // Re-cache the shell: the old cached '/' HTML references hashed entry
      // chunks that a redeploy deletes (emptyOutDir). Serving that stale HTML
      // as the offline fallback 404s the entry script — the app renders as a
      // dead page under the cached chrome ("overlay, can do nothing").
      caches.open(CACHE).then(c =>
        Promise.allSettled(SHELL.map(u =>
          c.add(new Request(u, {cache: 'reload'}))
        ))
      )
    ).then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', e => {
  const url = new URL(e.request.url);

  // Never cache: stream URLs, API, auth, admin, classic watch pages.
  // React app routes and hashed Vite assets remain cache candidates so the
  // installed app has a shell fallback without caching media responses.
  if (
    /^\\/[A-Za-z0-9_-]*[A-Za-z_-]\\d+$/.test(url.pathname) ||
    url.pathname.startsWith('/api/') ||
    url.pathname.startsWith('/auth/') ||
    url.pathname.startsWith('/admin') ||
    url.pathname.startsWith('/watch/') ||
    url.pathname.startsWith('/play/') ||
    url.pathname.startsWith('/book/') ||
    url.pathname.startsWith('/hls/')
  ) return;

  // manifest.json — always network-first so updated icon hash URLs are
  // picked up immediately. Previously cached cache-first which meant the
  // old manifest (with old icon URL) kept being served even after redeploy.
  if (url.pathname === '/manifest.json') {
    e.respondWith(
      fetch(e.request).catch(() => caches.match(e.request))
    );
    return;
  }

  // Hashed Vite assets: the hash in the filename makes them immutable, but
  // the cache must not outlive the deploy — cache-first served the PREVIOUS
  // deploy's chunk after a redeploy (same SW cache name back then), so the
  // app kept running old code no matter how often the user refreshed.
  // Stale-while-revalidate: instant paint from cache, fresh copy cached for
  // the next load.
  if (url.pathname.startsWith('/static/') ||
      url.pathname.match(/\\.(png|svg|ico|webmanifest|json)$/)) {
    e.respondWith(
      caches.open(CACHE).then(async (c) => {
        const cached = await c.match(e.request);
        const network = fetch(e.request).then((res) => {
          if (res.ok) c.put(e.request, res.clone());
          return res;
        }).catch(() => null);
        return cached || (await network) || Response.error();
      })
    );
    return;
  }

  // Navigation — network-first, cached shell fallback
  if (e.request.mode === 'navigate') {
    e.respondWith(
      fetch(e.request).catch(() => {
        return caches.match('/').then(r => r || fetch(e.request));
      })
    );
  }
});
""".replace("__CACHE_VERSION__", _cache_version()).replace(
    "__SHELL__", json.dumps(_SW_SHELL, separators=(",", ":"))
)


@routes.get("/sw.js")
async def service_worker(_request: web.Request) -> web.Response:
    return web.Response(
        text=_SW_JS,
        content_type="application/javascript",
        # no-cache so updates are picked up within one browser check cycle
        headers={"Cache-Control": "no-cache", "Service-Worker-Allowed": "/"},
    )


@routes.get("/search/suggest")
async def search_suggest(request: web.Request) -> web.Response:
    """Top-N matches for the nav dropdown.

    Cheap enough to run on every keystroke (debounced client-side):
    ~100us per item even for 1000-item catalogues. Returns a JSON list
    of {title, year, kind, url, poster_path, secure_hash, message_id}.
    """
    q = (request.query.get("q") or "").strip()
    try:
        limit = max(1, min(20, int(request.query.get("limit") or 8)))
    except ValueError:
        limit = 8
    results = media_index.suggest(q, limit=limit) if q else []
    return web.json_response(
        results,
        headers={"Cache-Control": "no-store"},
    )


@routes.get("/api/items")
async def api_items(request: web.Request) -> web.Response:
    """Bulk lookup: ``?keys=<hash><id>,<hash><id>,...`` → JSON array of
    minimal item dicts. Used by the hub's client-side "Continue
    watching" shelf, which reads keys from localStorage and needs the
    matching item metadata to render cards. Capped at 50 keys per call.
    """
    raw = (request.query.get("keys") or "").strip()
    if not raw:
        return web.json_response([], headers={"Cache-Control": "no-store"})
    keys = [k for k in raw.split(",") if k][:50]
    variant_keys = (request.query.get("variants") or "").split(",")
    resolved: list[tuple[str, HubItem]] = []
    for index, k in enumerate(keys):
        m = re.match(r"^([A-Za-z0-9_-]*[A-Za-z_-])(\d+)$", k)
        if not m:
            continue
        try:
            mid = int(m.group(2))
        except ValueError:
            continue
        item = media_index.get_item(mid)
        if item is None or item.secure_hash != m.group(1):
            continue
        # A shared episode CW key points to its canonical upload. Retain the
        # viewer's chosen variant whenever it is still a valid upload of that
        # exact episode, otherwise safely fall back to the canonical source.
        requested = variant_keys[index] if index < len(variant_keys) else ""
        candidate_match = re.match(r"^([A-Za-z0-9_-]*[A-Za-z_-])(\d+)$", requested)
        if candidate_match:
            candidate = media_index.get_item(int(candidate_match.group(2)))
            if (candidate is not None and candidate.secure_hash == candidate_match.group(1)
                    and media_index.canonical_watch_variant(candidate).message_id
                    == media_index.canonical_watch_variant(item).message_id):
                item = candidate
        resolved.append((k, item))

    out = []
    _art_cache = media_index.group_art_cache_for(item for _k, item in resolved)
    for k, item in resolved:
        # Prefer a series episode's parent show title for the card label
        # so the Continue-watching shelf reads coherently.
        label = (item.series_title or "") if item.series_key else ""
        ep_label = ""
        if item.series_key and item.season is not None and item.episode is not None:
            ep_label = f"S{item.season:02d}E{item.episode:02d}"
        # Next-episode recommendation for series items — shown when the
        # current episode is near completion (≥85%) so the CW shelf can
        # seamlessly pivot to "Up Next: S01E02" without waiting for the
        # user to finish and re-visit the series page.
        next_ep = None
        if item.series_key and item.season is not None and item.episode is not None:
            next_raw = media_index.next_episode(item)
            if next_raw:
                key_match = re.match(r"^/watch/([A-Za-z0-9_-]*[A-Za-z_-])(\d+)$", str(next_raw.get("url") or ""))
                nxt = media_index.get_item(int(key_match.group(2))) if key_match else None
                if nxt is not None and key_match and nxt.secure_hash == key_match.group(1):
                    nxt_ep_label = (
                        f"S{nxt.season:02d}E{nxt.episode:02d}"
                        if nxt.season is not None and nxt.episode is not None
                        else ""
                    )
                    next_ep = {
                        "key": f"{nxt.secure_hash}{nxt.message_id}",
                        "episode_label": nxt_ep_label,
                        "title": nxt.title,
                        "watch_url": f"/watch/{nxt.secure_hash}{nxt.message_id}",
                        "thumb_url": f"/thumb/{nxt.secure_hash}{nxt.message_id}.jpg",
                        "poster_path": media_index.poster_path_for_item(nxt, cache=_art_cache),
                    }
        canonical = media_index.canonical_watch_variant(item)
        out.append({
            "key": k,
            "canonical_key": f"{canonical.secure_hash}{canonical.message_id}",
            "variant_key": f"{item.secure_hash}{item.message_id}",
            "message_id": item.message_id,
            "secure_hash": item.secure_hash,
            "title": item.title,
            "series_title": label,
            "episode_label": ep_label,
            "year": item.year,
            "poster_path": media_index.poster_path_for_item(item, cache=_art_cache),
            "kind": "series" if item.series_key else ("movie" if item.movie_key else ""),
            "media_kind": item.media_kind or "",
            "watch_url": f"/watch/{item.secure_hash}{item.message_id}",
            # Always return a /thumb/ URL — the endpoint has an ffmpeg
            # fallback for items without a native Telegram thumb. The
            # <img onerror> in the consumer will hide the image if even
            # the fallback fails (truly broken file).
            "thumb_url": (
                f"/thumb/{item.secure_hash}{item.message_id}.jpg"
                f"{'?v=audio3' if (item.media_kind or '') == 'audio' else ''}"
            ),
            "next_episode": next_ep,
        })
    return web.json_response(out, headers={"Cache-Control": "no-store"})


@routes.get(r"/movie/{key:[a-z0-9][a-z0-9:\-]*}")
async def hub_movie(request: web.Request) -> web.Response:
    """One movie: list every upload variant so the user picks which to play."""
    key = request.match_info["key"]
    from main.server.spa_routes import _app_index_response
    return _app_index_response(request)

    variants = media_index.variants_for_movie(key)
    if not variants:
        raise web.HTTPNotFound(
            text="We couldn't find that movie in the catalogue.",
        )

    # Prefer the enriched variant for the page's TMDB metadata — any one
    # variant works since they all point at the same film.
    enriched = next((v for v in variants if v.tmdb_id), variants[0])
    cache_key = f"movie:{key}"
    body = _cache_get(cache_key)
    if not body:
        tpl = _env.get_template("movie.html")
        body = await tpl.render_async(
            title=enriched.title,
            year=enriched.year,
            variant_count=len(variants),
            variants=variants,
            meta=enriched,
            share_title=f"{enriched.title}{f' ({enriched.year})' if enriched.year else ''}",
            share_description=share_meta.compact_description(
                enriched.overview,
                enriched.description,
                fallback=f"{len(variants)} version{'' if len(variants) == 1 else 's'} available on TeleDirect",
            ),
            share_image=share_meta.item_image_url(enriched),
            share_url=share_meta.absolute_url(f"movie/{key}"),
            share_type="video.movie",
        )
        _cache_set(cache_key, body)
    return _html(body)


@routes.get(r"/series/{key:[a-z0-9][a-z0-9\-]*}")
async def hub_series(request: web.Request) -> web.Response:
    """One series: episode list grouped by season.

    Server-side season pagination: ``?season=<N|misc|all>`` selects which
    bucket to render. Default for multi-season shows is the latest
    numbered season — keeps DOM size + thumb fetches bounded even on
    100+ episode catalogues.
    """
    key = request.match_info["key"]
    from main.server.spa_routes import _app_index_response
    return _app_index_response(request)

    episodes = media_index.episodes_for_series(key)
    if not episodes:
        raise web.HTTPNotFound(
            text="We couldn't find that series in the catalogue.",
        )

    # Numbered seasons in the catalogue (excludes the None bucket).
    # Use ``is not None`` rather than truthiness so a Season 0 ("specials"
    # in TVDB convention) is kept distinct from misc/unbucketed episodes.
    numbered_seasons = sorted({e.season for e in episodes if e.season is not None})
    has_misc = any(e.season is None for e in episodes)

    seasons: dict = {}
    if len(numbered_seasons) == 1:
        # Single-season show: even uploads without SxxEyy in their filename
        # must belong to that one season. Folding them in avoids the
        # confusing "Episodes" bucket sitting alongside "Season N".
        only_season = numbered_seasons[0]
        seasons[only_season] = list(episodes)
        has_misc = False
    else:
        # Key by season number (``None`` for misc). Keeping None as the
        # bucket key — rather than coercing to 0 — preserves the
        # distinction between Season 0 specials and unbucketed misc.
        for ep in episodes:
            seasons.setdefault(ep.season, []).append(ep)

    # Within each season, collapse episodes that share the same episode
    # number into a single card whose ``variants`` list holds every
    # quality/size variant. The watch link points at the largest
    # variant (typically the highest quality); a chip row underneath
    # lets the user pick a smaller one. Items with the same
    # ``secure_hash`` are true duplicates — surfaced as a count so the
    # operator knows to clean them up.
    season_blocks = []
    # Sort by season number, putting the None (misc) bucket last so it
    # always renders below the numbered seasons. ``None`` can't be
    # compared to int directly so we sort on a tuple.
    for s, eps in sorted(seasons.items(), key=lambda kv: (kv[0] is None, kv[0])):
        by_ep: dict = {}
        extras: list = []
        for e in eps:
            if e.episode is None:
                extras.append(e)
            else:
                # Key on (episode, episode_end) so a range file E01-E03
                # and a standalone E01 are separate cards, not variants.
                by_ep.setdefault((e.episode, e.episode_end), []).append(e)
        entries = []
        for ep_key in sorted(by_ep.keys()):
            variants_all = sorted(
                by_ep[ep_key], key=lambda v: -(v.file_size or 0),
            )
            seen_hash: set = set()
            unique_variants: list = []
            duplicates: list = []
            for v in variants_all:
                if v.secure_hash and v.secure_hash in seen_hash:
                    duplicates.append(v)
                else:
                    if v.secure_hash:
                        seen_hash.add(v.secure_hash)
                    unique_variants.append(v)
            entries.append({
                "rep": unique_variants[0],
                "variants": unique_variants,
                "duplicate_count": len(duplicates),
            })
        # Episodes without an episode number get their own entry each
        # (we can't reliably collapse them).
        for e in extras:
            entries.append({
                "rep": e, "variants": [e], "duplicate_count": 0,
            })
        season_blocks.append({"season": s, "entries": entries})

    # ── Season selection (server-side pagination) ─────────────────────
    # Build the dropdown options first so the template has a complete
    # picture regardless of what the user picked. Options are:
    #   - one per numbered season (oldest → newest reads naturally for TV)
    #   - "Other" iff there are unnumbered episodes (multi-season only)
    #   - "All seasons" as the cross-season search escape hatch
    season_options: list = []
    for s in numbered_seasons:
        season_options.append({"value": str(s), "label": f"Season {s}"})
    if has_misc:
        season_options.append({"value": "misc", "label": "Other episodes"})
    show_selector = len(season_options) > 1
    if show_selector:
        season_options.append({"value": "all", "label": "All seasons"})

    # Parse + validate ?season=...
    sel_raw = (request.query.get("season") or "").strip().lower()
    valid_values = {opt["value"] for opt in season_options}
    if sel_raw in valid_values:
        selected = sel_raw
    elif show_selector:
        # Default to the latest numbered season — matches the "what's
        # new" expectation for ongoing shows.
        selected = str(numbered_seasons[-1]) if numbered_seasons else "misc"
    else:
        selected = "all"  # single-season or all-misc: render everything

    # Filter the rendered blocks. ``season_blocks`` is keyed by season
    # number (None for misc/unbucketed).
    if selected == "all":
        visible_blocks = season_blocks
    elif selected == "misc":
        visible_blocks = [b for b in season_blocks if b["season"] is None]
    else:
        try:
            sel_int = int(selected)
        except ValueError:
            visible_blocks = []
        else:
            visible_blocks = [b for b in season_blocks if b["season"] == sel_int]

    # Thumbnails are rendered only for the representative entry, not for
    # each variant (variant chips show quality/size, no image). Scope
    # the L2 hydration to ``rep`` only.
    visible_episodes = [
        entry["rep"].message_id
        for blk in visible_blocks
        for entry in blk["entries"]
    ]

    # Fire-and-forget: bulk-warm L1 thumb cache from Mongo in the background
    # so the browser's parallel /thumb/ requests hit warm L1. Don't block
    # the response — the prewarm is a best-effort optimisation, not required
    # to render the page.
    asyncio.create_task(thumb_cache.prewarm_from_store(visible_episodes))

    # First enriched episode (if any) carries the show-level TMDB data.
    enriched = next((e for e in episodes if e.tmdb_id), episodes[0])
    tpl = _env.get_template("series.html")
    # Total distinct episodes across the whole series (used by the hub card
    # and the "N across M seasons" note when a specific season is selected).
    total_episode_count = (
        len({(e.season, e.episode) for e in episodes if e.episode is not None})
        or len(episodes)
    )

    # Count only what's currently visible so the header matches the page.
    # When "all" is selected this equals total_episode_count.
    visible_entries = [
        entry
        for blk in visible_blocks
        for entry in blk["entries"]
    ]
    visible_episode_count = len(visible_entries) or len(visible_blocks)

    cache_key = f"series:{key}:{selected}"
    body = _cache_get(cache_key)
    if not body:
        series_title = episodes[0].series_title or key
        season_count = max(1, len(numbered_seasons))
        body = await tpl.render_async(
            meta=enriched,
            series_title=series_title,
            series_key=key,
            season_blocks=visible_blocks,
            season_options=season_options,
            show_selector=show_selector,
            selected_season=selected,
            episode_count=visible_episode_count,
            total_episode_count=total_episode_count,
            season_count=season_count,
            share_title=series_title,
            share_description=share_meta.compact_description(
                enriched.overview,
                enriched.description,
                fallback=(
                    f"{season_count} season{'' if season_count == 1 else 's'} · "
                    f"{total_episode_count} episode{'' if total_episode_count == 1 else 's'} on TeleDirect"
                ),
            ),
            share_image=share_meta.item_image_url(enriched),
            share_url=share_meta.absolute_url(f"series/{key}"),
            share_type="video.tv_show",
        )
        _cache_set(cache_key, body)
    return _html(body)


@routes.get(r"/album/{key:[a-z0-9][a-z0-9\-]*}")
async def hub_album(request: web.Request) -> web.Response:
    """One album: track listing."""
    key = request.match_info["key"]
    from main.server.spa_routes import _app_index_response
    return _app_index_response(request)

    tracks = media_index.tracks_for_album(key)
    if not tracks:
        raise web.HTTPNotFound(text="Album not found in catalogue.")

    # Fire-and-forget thumb prewarm — don't block the response
    asyncio.create_task(thumb_cache.prewarm_from_store(
        thumb_cache.cache_id(t.message_id, audio=True) for t in tracks
    ))

    # Prefer a track that has both artist metadata AND a thumbnail for the album art.
    # Fall back to first-with-artist, then any track.
    rep = (
        next((t for t in tracks if t.artist and t.has_thumb), None)
        or next((t for t in tracks if t.artist), None)
        or tracks[0]
    )
    # Compute display artist the same way _build_album_group does — show
    # "Various Artists" for multi-artist albums (soundtracks, compilations).
    unique_artists = {t.artist for t in tracks if t.artist}
    if len(unique_artists) == 1:
        display_artist = unique_artists.pop()
    elif len(unique_artists) > 1:
        display_artist = "Various Artists"
    else:
        display_artist = ""
    cache_key = f"album:{key}"
    body = _cache_get(cache_key)
    if not body:
        tpl = _env.get_template("album.html")
        body = await tpl.render_async(
            album_title=rep.album_title or rep.title or key,
            artist=display_artist,
            album_key=key,
            tracks=tracks,
            track_count=len(tracks),
            meta=rep,
        )
        _cache_set(cache_key, body)
    return _html(body)


@routes.get(r"/artist/{slug:[a-z0-9][a-z0-9\-]*}")
async def hub_artist(request: web.Request) -> web.Response:
    """All tracks by a single artist."""
    slug = request.match_info["slug"]
    from main.server.spa_routes import _app_index_response
    return _app_index_response(request)

    tracks = media_index.tracks_by_artist_slug(slug)
    if not tracks:
        raise web.HTTPNotFound(text="Artist not found in catalogue.")
    artist_name = media_index.artist_display_name(slug)
    cache_key = f"artist:{slug}"
    body = _cache_get(cache_key)
    if not body:
        tpl = _env.get_template("artist.html")
        body = await tpl.render_async(artist=artist_name, slug=slug, tracks=tracks)
        _cache_set(cache_key, body)
    return _html(body)


@routes.get(r"/person/{slug:[a-z0-9][a-z0-9\-]*}")
async def hub_person(request: web.Request) -> web.Response:
    """Filmography page: all titles featuring a cast member or director."""
    slug = request.match_info["slug"]
    from main.server.spa_routes import _app_index_response
    return _app_index_response(request)

    # Cache guard FIRST — avoid O(N×M) catalogue scans on every cache hit.
    cache_key = f"person:{slug}"
    body = _cache_get(cache_key)
    if body:
        return _html(body)

    cast_items = media_index.items_by_cast_slug(slug)
    directed_items = media_index.items_by_director_slug(slug)
    if not cast_items and not directed_items:
        raise web.HTTPNotFound(text="Person not found in catalogue.")

    # Extract display name from already-computed lists — avoids two extra
    # full catalogue scans that person_display_name() would otherwise do.
    person_name = (
        next((n for it in cast_items for n in (it.cast or [])
              if media_index._person_slug(n) == slug), None)
        or next((n for it in directed_items
                 for n in media_index._director_credits(it.director or "")
                 if media_index._person_slug(n) == slug), None)
        or slug
    )

    if cast_items and directed_items:
        role_label = "Actor & Director"
    elif directed_items:
        role_label = "Director"
    else:
        role_label = "Actor"

    # Unique title count — an actor-director on the same film appears in
    # both lists; count distinct message IDs to avoid inflating the total.
    total_unique = len(
        {it.message_id for it in cast_items} | {it.message_id for it in directed_items}
    )

    tpl = _env.get_template("person.html")
    body = await tpl.render_async(
        person=person_name,
        slug=slug,
        cast_items=cast_items,
        directed_items=directed_items,
        role_label=role_label,
        total_unique=total_unique,
    )
    _cache_set(cache_key, body)
    return _html(body)


# Square music-note placeholder for audio tracks with no extractable art —
# looks intentional (unlike a broken image) and matches the in-app music icon.
_AUDIO_PLACEHOLDER_SVG = (
    b'<svg xmlns="http://www.w3.org/2000/svg" width="342" height="342" viewBox="0 0 342 342" '
    b'role="img" aria-label="Music">'
    b'<rect width="342" height="342" rx="26" fill="#0b0f14"/>'
    b'<g fill="none" stroke="#475569" stroke-width="14" stroke-linecap="round" stroke-linejoin="round">'
    b'<path d="M150 210V112"/><path d="M226 190V94"/><path d="M150 112 226 94"/></g>'
    b'<circle cx="132" cy="212" r="20" fill="#475569"/>'
    b'<circle cx="208" cy="192" r="20" fill="#475569"/></svg>'
)


@routes.get(r"/thumb/{hash:[A-Za-z0-9_-]*[A-Za-z_-]}{id:\d+}.jpg")
async def hub_thumb(request: web.Request) -> web.Response:
    secure_hash = request.match_info["hash"]
    message_id = int(request.match_info["id"])
    item = media_index.get_item(message_id)
    if item is None:
        raise web.HTTPNotFound(text="thumb not found")
    if item.secure_hash != secure_hash:
        raise web.HTTPForbidden(text="Invalid hash")

    def _thumb_response(data: bytes, *, cache_control: str) -> web.Response:
        return web.Response(
            body=data,
            content_type="image/jpeg",
            headers={
                "Cache-Control": cache_control,
                "Content-Length": str(len(data)),
            },
        )

    def _media_bytes(bytesio) -> Optional[bytes]:
        if bytesio is None:
            return None
        return bytesio.getvalue() if hasattr(bytesio, "getvalue") else bytes(bytesio)

    async def fetch_telegram_audio_thumb() -> Optional[bytes]:
        try:
            message = await StreamBot.get_messages(Var.BIN_CHANNEL, message_id)
        except Exception:
            return None
        audio_msg = getattr(message, "audio", None)
        if not audio_msg:
            return None
        thumbs = getattr(audio_msg, "thumbs", None) or []
        if not thumbs:
            single = getattr(audio_msg, "thumb", None)
            if single:
                thumbs = [single]
        if not thumbs:
            return None
        try:
            bytesio = await StreamBot.download_media(thumbs[-1].file_id, in_memory=True)
            return _media_bytes(bytesio)
        except Exception:
            return None

    async def fetch() -> Optional[bytes]:
        try:
            message = await StreamBot.get_messages(Var.BIN_CHANNEL, message_id)
        except Exception:
            message = None
        if message is not None:
            audio_msg = getattr(message, "audio", None)
            if audio_msg:
                # Audio: keep the durable cache for high-quality embedded art
                # extracted by ffmpeg. Telegram's compressed thumb is served
                # separately as a short-lived fallback on cold requests.
                media = None  # proceed to ffmpeg APIC path
            else:
                media = (
                    getattr(message, "video", None)
                    or getattr(message, "animation", None)
                    or getattr(message, "document", None)
                )
            if media is not None:
                thumbs = getattr(media, "thumbs", None) or []
                if not thumbs:
                    single = getattr(media, "thumb", None)
                    if single:
                        thumbs = [single]
                if thumbs:
                    try:
                        bytesio = await StreamBot.download_media(
                            thumbs[-1].file_id, in_memory=True,
                        )
                        data = _media_bytes(bytesio)
                        if data is not None:
                            return data
                    except Exception:
                        pass  # fall through to ffmpeg fallback

        # Fallback: grab a frame via ffmpeg. Only attempt if the BIN_CHANNEL
        # message actually exists — if it's missing or empty, ffmpeg would
        # report "End of file" / "error reading header".
        # Reuse the already-fetched `message` rather than a second loopback
        # HEAD request (the stream route only accepts GET, not HEAD).
        if message is None or getattr(message, "empty", True):
            return None
        source_url = hls.internal_stream_url(secure_hash, message_id)
        # Warm the skeleton cache tail before ffmpeg. A full-file GET bypasses
        # the skeleton cache and streams from Telegram — the connection drops
        # before ffmpeg can find the MOOV atom (for non-faststart MP4).
        if item.file_size and item.file_size > 1024:
            import aiohttp as _aiohttp
            try:
                tail_start = max(0, item.file_size - 1024)
                async with _aiohttp.ClientSession() as _s:
                    async with _s.get(
                        source_url,
                        headers={"Range": f"bytes={tail_start}-"},
                        timeout=_aiohttp.ClientTimeout(total=45),
                    ) as _r:
                        await _r.read()
            except Exception:
                pass
        is_audio = getattr(item, "media_kind", "") == "audio"
        result = await hls.grab_thumbnail(
            source_url,
            duration=float(item.duration or 0),
            seek=1.0,
            is_audio=is_audio,
        )
        return result

    is_audio_item = getattr(item, "media_kind", "") == "audio"
    cache_key = thumb_cache.cache_id(message_id, audio=is_audio_item)

    if is_audio_item:
        cached = await thumb_cache.cached_only(cache_key)
        if cached is not None:
            return _thumb_response(
                cached,
                cache_control="public, max-age=86400, immutable",
            )
        fallback = await fetch_telegram_audio_thumb()
        if fallback is not None:
            try:
                asyncio.create_task(thumb_cache.cached_or_fetch(cache_key, fetch))
            except RuntimeError:
                pass
            return _thumb_response(
                fallback,
                cache_control="public, max-age=300",
            )

    data = await thumb_cache.cached_or_fetch(cache_key, fetch)
    if data is None:
        # No embedded / Telegram / ffmpeg-grabbable art. Serve a neutral
        # placeholder instead of a 404 so <img> tags that lack their own
        # fallback (mini-player, queue, now-playing) don't show the browser's
        # broken-image icon. Short cache so art extracted later can replace it.
        if is_audio_item:
            placeholder = _AUDIO_PLACEHOLDER_SVG
        else:
            from main.server.tmdb_images import _TMDB_IMAGE_PLACEHOLDER_SVG
            placeholder = _TMDB_IMAGE_PLACEHOLDER_SVG
        return web.Response(
            body=placeholder,
            content_type="image/svg+xml",
            headers={"Cache-Control": "public, max-age=300"},
        )

    return _thumb_response(
        data,
        cache_control="public, max-age=86400, immutable",
    )
