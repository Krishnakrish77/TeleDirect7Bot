# Taken from megadlbot_oss <https://github.com/eyaadh/megadlbot_oss/blob/master/mega/webserver/__init__.py>
# Thanks to Eyaadh <https://github.com/eyaadh>

import asyncio
import functools
import gzip
from html import escape
import logging
import os

from aiohttp import web

from .stream_routes import routes as stream_route_table
from .hls_routes import routes as hls_route_table
from .hub_routes import routes as hub_routes
from .admin_routes import routes as admin_routes
from .auth_routes import routes as auth_routes
from .watchlist_routes import routes as watchlist_routes
from .cw_routes import routes as cw_routes
from .wh_routes import routes as wh_routes
from .ratings_routes import routes as ratings_routes
from .dismiss_routes import routes as dismiss_routes
from .stats_routes import routes as stats_routes
from .iptv_routes import routes as iptv_routes
# NB: alias the route table to a distinct name — binding it to `spa_routes`
# would shadow the `main.server.spa_routes` submodule, so `from main.server
# import spa_routes` elsewhere would return this RouteTableDef instead of the
# module (breaking spa_routes._card / .invalidate_api_cache lookups).
from .spa_routes import routes as spa_route_table
from .ai_rec_routes import routes as ai_rec_routes
from .buddy_routes import routes as buddy_routes
from .rec_feedback_routes import routes as rec_feedback_routes
from .request_routes import routes as request_routes


# Default copy for each HTTP status we surface. Handlers can override
# by setting exc.text / exc.reason; the middleware falls back to these
# when nothing more specific is provided.
_DEFAULTS = {
    400: ("Bad request", "The request didn't make sense to the server."),
    403: ("Access denied", "You don't have permission to view this page."),
    404: ("Page not found", "We couldn't find what you were looking for."),
    405: ("Method not allowed", "That action isn't supported here."),
    415: ("Unsupported format", "This media format isn't streamable in the browser."),
    500: ("Something went wrong", "An error occurred on our side. Try again in a moment."),
    502: ("Upstream error", "A downstream service didn't respond. Try again shortly."),
    503: ("Service unavailable", "The server is starting up or overloaded. Try again shortly."),
    504: ("Timeout", "The server took too long to respond. Try again shortly."),
}


async def render_error(status: int, message: str = "",
                       title: str = "",
                       action_href: str = "",
                       action_label: str = "") -> web.Response:
    """Render a self-contained error page without the retired Jinja/Tailwind UI."""
    default_title, default_msg = _DEFAULTS.get(status, ("Error", ""))
    page_title = title or default_title
    page_message = message or default_msg
    primary_action = ""
    if action_href and action_label:
        primary_action = (
            f'<a class="error-action error-action-primary" href="{escape(action_href, quote=True)}">'
            f'{escape(action_label)}</a>'
        )
    body = f"""<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>{escape(page_title)} · TeleDirect</title>
<style>
  :root{{color-scheme:dark}}*{{box-sizing:border-box}}body{{margin:0;min-height:100vh;display:grid;place-items:center;padding:24px;background:#0b0c0e;color:#f8fafc;font:16px/1.5 Inter,ui-sans-serif,system-ui,sans-serif}}main{{width:min(100%,34rem);padding:32px;text-align:center;border:1px solid rgba(255,255,255,.1);border-radius:18px;background:#15171a;box-shadow:0 20px 50px rgba(0,0,0,.3)}}p{{color:#94a3b8}}.error-code{{margin:0 0 8px;color:#64748b;font-size:11px;font-weight:700;letter-spacing:.2em;text-transform:uppercase}}h1{{margin:0 0 12px;font-size:1.7rem}}.error-actions{{display:flex;flex-wrap:wrap;justify-content:center;gap:12px;margin-top:24px}}.error-action{{padding:10px 16px;border:1px solid rgba(255,255,255,.12);border-radius:9px;color:#cbd5e1;text-decoration:none;font-weight:600}}.error-action:hover{{background:#1f2227;color:#fff}}.error-action-primary{{border-color:#f97316;background:#f97316;color:#fff}}.error-action-primary:hover{{background:#ea580c}}
</style></head><body><main><p class="error-code">Error {status}</p><h1>{escape(page_title)}</h1><p>{escape(page_message)}</p><div class="error-actions">{primary_action}<a class="error-action" href="/">Back to library</a></div></main></body></html>"""
    return web.Response(
        text=body,
        status=status,
        content_type="text/html",
        charset="utf-8",
        headers={"Cache-Control": "no-store"},
    )


def _wants_html(request: web.Request) -> bool:
    accept = (request.headers.get("Accept") or "").lower()
    # Browser navigation requests always carry text/html. API clients
    # (curl, fetch with explicit JSON accept) get the raw aiohttp text
    # so they don't have to parse our chrome.
    if "text/html" in accept:
        return True
    return accept == ""  # default — likely a browser anyway


@web.middleware
async def error_middleware(request: web.Request, handler):
    """Wrap HTTPException responses with the styled error template.

    Catches anything in the 4xx/5xx range raised from a handler and, if
    the client looks like a browser, re-renders the response body
    through ``error.html`` while preserving the status code. API-shaped
    clients get the original plain-text body. Unhandled exceptions
    surface as 500 with the same treatment.
    """
    try:
        response = await handler(request)
    except web.HTTPException as exc:
        if exc.status < 400 or not _wants_html(request):
            raise
        # Use the HTTPException's text/reason as the message when it's
        # something other than the boilerplate Python sets by default.
        message = ""
        if exc.text and exc.text != exc.reason:
            message = exc.text
        return await render_error(exc.status, message=message)
    except Exception:
        logging.exception("Unhandled error in %s %s", request.method, request.path)
        if _wants_html(request):
            return await render_error(500)
        raise

    if response.status >= 400 and _wants_html(request):
        # Plain-text responses produced via web.Response(status=...)
        # rather than raised exceptions — still wrap them.
        ctype = (response.content_type or "").lower()
        if ctype.startswith("text/plain") or not response.body:
            return await render_error(response.status, message=response.text or "")
    return response


_STATE_CHANGING_METHODS = {"POST", "PUT", "DELETE", "PATCH"}


def _csrf_extract_host(value: str) -> str | None:
    if not value:
        return None
    try:
        import urllib.parse as _urlparse
        parsed = _urlparse.urlparse(value)
        if parsed.hostname:
            return parsed.hostname
        # Fallback for bare host values (no scheme) e.g. "example.com:8080"
        bare = value.split("/")[0].split("?")[0].split("#")[0].strip()
        if ":" in bare:
            # strip port if present but keep IPv6 bracket handling simple
            if bare.startswith("["):
                # IPv6 literal like [::1]:8080
                end = bare.find("]")
                if end != -1:
                    return bare[1:end] or None
            else:
                bare = bare.split(":")[0]
        return bare or None
    except Exception:
        return None


def _csrf_get_allowed() -> tuple[set[str], set[str]]:
    """Return (allowed_hosts, allowed_origins) derived from Var."""
    try:
        from main.vars import Var as _Var
    except Exception:
        return set(), set()
    allowed_hosts: set[str] = set()
    allowed_origins: set[str] = set()
    try:
        fqdn = getattr(_Var, "FQDN", "") or ""
        # Skip placeholder bind addresses (0.0.0.0 not a visitable Origin host)
        if fqdn and fqdn.lower() not in {"0.0.0.0", "::"}:
            allowed_hosts.add(fqdn.lower())
    except Exception:
        pass
    # Derive the bound host only when it is a real, specific address.
    # localhost/127.0.0.1 are NOT auto-added for 0.0.0.0: a browser page on
    # any origin can post to http://localhost:PORT/ on the *victim's* machine,
    # so allowing it by default punches a CSRF hole in every production
    # deployment. Local dev opt-ins via DEV_ALLOWED_HOSTS (below).
    try:
        bind = getattr(_Var, "BIND_ADDRESS", "") or ""
        if bind and bind not in ("0.0.0.0", "::"):
            allowed_hosts.add(bind.lower())
    except Exception:
        pass
    # Explicit dev opt-in: comma-separated extra hosts (e.g.
    # "localhost,127.0.0.1") for local CSRF-protected testing.
    try:
        import os as _os
        for _dev in _os.environ.get("DEV_ALLOWED_HOSTS", "").split(","):
            _dev = _dev.strip().lower()
            if _dev:
                allowed_hosts.add(_dev)
    except Exception:
        pass
    try:
        url = getattr(_Var, "URL", "") or ""
        if url:
            import urllib.parse as _urlparse
            parsed = _urlparse.urlparse(url)
            if parsed.hostname and parsed.hostname.lower() not in {"0.0.0.0", "::"}:
                allowed_hosts.add(parsed.hostname.lower())
            if parsed.scheme and parsed.netloc:
                allowed_origins.add(f"{parsed.scheme.lower()}://{parsed.netloc.lower()}")
    except Exception:
        pass
    return allowed_hosts, allowed_origins


def _csrf_origin_allowed(origin: str, allowed_hosts: set[str], allowed_origins: set[str]) -> bool:
    """Check Origin header: exact origin match or host in allowed set."""
    import urllib.parse as _urlparse
    try:
        parsed = _urlparse.urlparse(origin)
    except Exception:
        return False
    # Full origin compare (scheme://netloc includes port when present)
    if parsed.scheme and parsed.netloc:
        cand = f"{parsed.scheme.lower()}://{parsed.netloc.lower()}"
        if cand in allowed_origins:
            return True
        if parsed.hostname and parsed.hostname.lower() in allowed_hosts:
            return True
        return False
    if parsed.hostname:
        return parsed.hostname.lower() in allowed_hosts
    # Origin without scheme/host — try bare extraction
    bare_host = _csrf_extract_host(origin)
    return bool(bare_host and bare_host.lower() in allowed_hosts)


@web.middleware
async def csrf_middleware(request: web.Request, handler):
    """Reject cross-site state-changing requests that carry the session cookie.

    Only fires for POST/PUT/DELETE/PATCH when a ``td_session`` cookie is present
    and no ``Authorization: Bearer`` header is sent (Bearer-only API flows are
    intentionally exempt).  Validation is strict on Origin when present — its
    full scheme://host[:port] must match Var.FQDN/Var.URL, or its hostname
    must be in the allowed set.  When Origin is absent we fall back to the
    Referer host.  Empty Origin *and* Referer is allowed for same-origin form
    posts (some browsers/fetch configurations omit both).  If the server's own
    allow-list cannot be derived (misconfigured FQDN/BIND_ADDRESS) the
    request is rejected rather than allowed.
    """
    if request.method in _STATE_CHANGING_METHODS:
        cookie = request.cookies.get("td_session")
        auth = request.headers.get("Authorization", "")
        if cookie and not auth.startswith("Bearer "):
            origin = (request.headers.get("Origin") or "").strip()
            referer = (request.headers.get("Referer") or "").strip()
            # Modern browsers always attach Fetch Metadata on cross-site
            # navigations; a non-same-site value is authoritative even when
            # Origin/Referer were stripped by redirects or privacy features.
            # "same-site" (sibling subdomain) and "cross-site" are both
            # rejected; "same-origin" and "none" (user-typed address bar)
            # pass through to the Origin/Referer checks below.
            fetch_site = (request.headers.get("Sec-Fetch-Site") or "").strip().lower()
            if fetch_site and fetch_site not in ("same-origin", "none"):
                logging.warning(
                    "CSRF fetch-metadata check failed: method=%s path=%s sec-fetch-site=%s",
                    request.method, request.path, fetch_site,
                )
                return web.json_response({"error": "CSRF check failed", "reason": "cross-site request"}, status=403)
            allowed_hosts, allowed_origins = _csrf_get_allowed()
            # Fail closed — an empty allow-list means we cannot validate the
            # request origin, so reject cookie-authenticated writes instead of
            # silently skipping the check. Operators must set FQDN or
            # BIND_ADDRESS correctly.
            if not allowed_hosts and not allowed_origins:
                logging.warning(
                    "CSRF check failed: no allowed hosts configured (FQDN/BIND_ADDRESS empty); rejecting %s %s",
                    request.method, request.path,
                )
                return web.json_response({"error": "CSRF check failed", "reason": "server misconfigured"}, status=403)
            if origin:
                if not _csrf_origin_allowed(origin, allowed_hosts, allowed_origins):
                    _o_host = _csrf_extract_host(origin) or origin[:64]
                    logging.warning(
                        "CSRF origin check failed: method=%s path=%s host=%s",
                        request.method, request.path, _o_host,
                    )
                    return web.json_response({"error": "CSRF check failed", "reason": "origin mismatch"}, status=403)
            elif referer:
                host = _csrf_extract_host(referer)
                if host is None:
                    _r_snip = referer[:64]
                    logging.warning(
                        "CSRF referer check failed: method=%s path=%s referer_unparseable=%s",
                        request.method, request.path, _r_snip,
                    )
                    return web.json_response({"error": "CSRF check failed", "reason": "referer mismatch"}, status=403)
                if host.lower() not in allowed_hosts:
                    _r_host = _csrf_extract_host(referer) or referer[:64]
                    logging.warning(
                        "CSRF referer check failed: method=%s path=%s host=%s",
                        request.method, request.path, _r_host,
                    )
                    return web.json_response({"error": "CSRF check failed", "reason": "referer mismatch"}, status=403)
            else:
                # Both Origin and Referer empty — allow same-origin form post
                pass
    return await handler(request)



@web.middleware
async def mongo_readiness_middleware(request: web.Request, handler):
    """Serve a deliberate maintenance response while Mongo reconnects."""
    # Caption URLs are authenticated by their per-media secure hash and can
    # serve embedded tracks directly from Telegram.  Do not make a viewer who
    # has already opened a video lose captions merely because the catalogue's
    # optional Mongo mirror is reconnecting.
    if (
        request.path == "/healthz"
        or request.path.startswith("/static/")
        or request.path.startswith("/sub/")
    ):
        return await handler(request)
    from main.utils import media_index
    if not media_index.store_ready():
        message = "The media catalogue is reconnecting. Please try again shortly."
        if _wants_html(request):
            return await render_error(
                503, message=message, title="Temporarily unavailable",
                action_href="/app", action_label="Try again",
            )
        return web.json_response({"error": "catalogue unavailable", "retry": True}, status=503)
    return await handler(request)


STATIC_DIR = os.path.join(os.path.dirname(__file__), "static")

# Don't waste CPU compressing payloads smaller than this — gzip headers
# themselves cost ~25 bytes.
GZIP_MIN_BYTES = 1024

# Content-Types that gzip well. Skip already-compressed binaries.
_GZIPPABLE = (
    "text/",
    "application/javascript",
    "application/json",
    "application/xml",
    "application/vnd.apple.mpegurl",
    "image/svg+xml",
)


_SECURITY_HEADERS = {
    # Prevent MIME-type sniffing — browsers must respect Content-Type.
    "X-Content-Type-Options": "nosniff",
    # Block legacy browsers from rendering the page inside a frame
    # (clickjacking protection for the admin panel).
    "X-Frame-Options": "SAMEORIGIN",
    # Don't send the full Referrer URL to third-party origins (leaks
    # file IDs and user tokens embedded in paths).
    "Referrer-Policy": "strict-origin-when-cross-origin",
    # Basic XSS filter for old IE/Edge (belt-and-suspenders alongside CSP).
    "X-XSS-Protection": "1; mode=block",
}

# Applied to text/html responses only — script-src is meaningless on JSON.
# Derived from what the React bundle actually loads:
#   script-src 'self'            — the Vite bundle (no inline scripts)
#   script-src https://telegram.org — Telegram Login Widget (layout.tsx)
#   worker-src 'self' blob:      — libpgs PGS subtitle worker (pgs.ts)
#   media-src 'self' blob:       — WebVTT/subtitle blobs (subtitles.ts, watch.tsx)
#   img-src https:               — Telegram CDN photo URLs carried in the JWT
# style-src 'unsafe-inline' is the one concession: the error template renders
# an inline <style> block; style injection is low-severity while script-src
# stays strict.
_CONTENT_SECURITY_POLICY = (
    "default-src 'self'; "
    "script-src 'self' https://telegram.org; "
    "style-src 'self' 'unsafe-inline'; "
    "img-src 'self' data: blob: https:; "
    "media-src 'self' blob:; "
    "font-src 'self'; "
    "connect-src 'self'; "
    "worker-src 'self' blob:; "
    "object-src 'none'; "
    "base-uri 'self'; "
    "form-action 'self'; "
    "frame-ancestors 'none'"
)


@web.middleware
async def security_middleware(request: web.Request, handler):
    """Attach security headers to every HTML/JSON response.

    Stream responses (byte-range audio/video) are left untouched so
    the browser media pipeline is not disrupted.  HLS variant and
    segment responses skip HSTS to avoid issues with local/dev proxies.
    """
    from main.vars import Var as _Var
    response = await handler(request)
    # Cache-Control for static assets — web.static() serves these as
    # FileResponse (a StreamResponse), so they'd otherwise fall through the
    # isinstance guard below with no caching hint and revalidate (304) on
    # every navigation.  Vite content-hashes files under /static/app/assets/,
    # so those URLs never change → cache them for a year, immutable.  Other
    # static files (icons, manifest) get a short revalidation window.
    if request.path.startswith("/static/"):
        if "/assets/" in request.path:
            response.headers.setdefault("Cache-Control", "public, max-age=31536000, immutable")
        else:
            response.headers.setdefault("Cache-Control", "public, max-age=3600")
    # Don't modify streaming or binary responses.
    if not isinstance(response, web.Response):
        return response
    ctype = (response.content_type or "").lower()
    if not (ctype.startswith("text/") or ctype.startswith("application/")):
        return response
    for k, v in _SECURITY_HEADERS.items():
        response.headers.setdefault(k, v)
    if ctype.startswith("text/html"):
        response.headers.setdefault("X-Robots-Tag", "noindex, nofollow, noarchive")
        response.headers.setdefault("Content-Security-Policy", _CONTENT_SECURITY_POLICY)
    # HSTS — only on HTTPS deployments.  Tell browsers to always use
    # HTTPS for this origin for the next year.
    if _Var.HAS_SSL or getattr(_Var, "ON_KOYEB", False):
        response.headers.setdefault(
            "Strict-Transport-Security",
            "max-age=31536000; includeSubDomains",
        )
    return response


@web.middleware
async def gzip_middleware(request: web.Request, handler):
    response: web.StreamResponse = await handler(request)

    # Only compress regular Response bodies (not StreamResponse, which we
    # use for HLS segments — those are already binary TS bytes).
    if not isinstance(response, web.Response):
        return response
    if response.body is None:
        return response
    # Cached SPA payloads are stored pre-gzipped and already carry
    # Content-Encoding — never double-compress them.
    if "gzip" in response.headers.get("Content-Encoding", ""):
        return response
    if "gzip" not in request.headers.get("Accept-Encoding", ""):
        return response

    ctype = (response.content_type or "").lower()
    if not any(ctype.startswith(p) for p in _GZIPPABLE):
        return response

    body = response.body
    if isinstance(body, web.Response):  # paranoia; shouldn't happen
        return response
    raw = bytes(body) if not isinstance(body, (bytes, bytearray)) else bytes(body)
    if len(raw) < GZIP_MIN_BYTES:
        return response

    # gzip.compress is CPU-bound; run it off the event loop so one large
    # payload cannot stall every in-flight request.
    loop = asyncio.get_running_loop()
    compressed = await loop.run_in_executor(
        None, functools.partial(gzip.compress, raw, 6, mtime=0)
    )
    response.body = compressed
    response.headers["Content-Encoding"] = "gzip"
    response.headers["Content-Length"] = str(len(compressed))
    vary = response.headers.get("Vary")
    response.headers["Vary"] = f"{vary}, Accept-Encoding" if vary else "Accept-Encoding"
    return response


def web_server():
    # error_middleware runs OUTSIDE gzip so the rendered HTML still
    # benefits from compression on the way out.
    web_app = web.Application(
        client_max_size=30000000,
        middlewares=[csrf_middleware, error_middleware, security_middleware, gzip_middleware, mongo_readiness_middleware],
    )
    # Order matters: specific prefixes (hub, hls) first so they don't get
    # swallowed by the catch-all /{path:\S+} byte-stream route at the end.
    web_app.add_routes(auth_routes)
    web_app.add_routes(watchlist_routes)
    web_app.add_routes(cw_routes)
    web_app.add_routes(wh_routes)
    web_app.add_routes(ratings_routes)
    web_app.add_routes(dismiss_routes)
    web_app.add_routes(stats_routes)
    web_app.add_routes(iptv_routes)
    from .photo_routes import routes as photo_routes
    web_app.add_routes(photo_routes)
    web_app.add_routes(spa_route_table)
    web_app.add_routes(ai_rec_routes)
    web_app.add_routes(buddy_routes)
    web_app.add_routes(rec_feedback_routes)
    web_app.add_routes(request_routes)
    web_app.add_routes(admin_routes)
    web_app.add_routes(hub_routes)
    web_app.add_routes(hls_route_table)
    if os.path.isdir(STATIC_DIR):
        web_app.add_routes([web.static("/static", STATIC_DIR)])
    web_app.add_routes(stream_route_table)
    return web_app
