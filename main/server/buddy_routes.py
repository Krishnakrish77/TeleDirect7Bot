"""Movie Buddy endpoints — opt-in, spoiler-safe Gemini chat.

The per-user flag lives under /api/app/buddy/*; the chat itself sits beside
the other AI routes under /api/app/ai/buddy/*. All four require a logged-in
user and a configured GEMINI_API_KEY; chat/history additionally require the
user's buddy flag.
"""

from __future__ import annotations

import logging
import time
from typing import Optional

from aiohttp import web

from main.utils import buddy_context, buddy_store, buddy_tools, gemini
from main.utils.user_auth import get_user
from main.vars import Var

routes = web.RouteTableDef()

_MESSAGE_CAP = 2000  # chars; longer messages are rejected with 400

# Per-user token bucket, copied from ai_rec_routes and tuned for chat
# (burst 8, ~1 token per 10s). ponytail: in-memory / per process — fine for
# the single-instance deploy; move to a shared store if multi-instance.
_RATE_CAPACITY = 8.0
_RATE_REFILL_PER_SEC = 0.1
_RATE_RETRY_AFTER = 10
_buckets: dict[int, tuple[float, float]] = {}


def _uid(request: web.Request) -> Optional[int]:
    user = get_user(request)
    if not user:
        return None
    try:
        return int(user["sub"])
    except (KeyError, TypeError, ValueError):
        return None


def _take_token(user_id: int) -> bool:
    now = time.monotonic()
    tokens, last = _buckets.get(user_id, (_RATE_CAPACITY, now))
    tokens = min(_RATE_CAPACITY, tokens + (now - last) * _RATE_REFILL_PER_SEC)
    if tokens < 1:
        _buckets[user_id] = (tokens, now)
        return False
    _buckets[user_id] = (tokens - 1, now)
    # Drop long-idle buckets so the dict doesn't grow once per distinct user
    # for the life of the process. A dropped bucket refills to full capacity,
    # which is the correct treatment for a user absent this long anyway.
    if len(_buckets) > 256:
        idle_cutoff = now - _RATE_CAPACITY / _RATE_REFILL_PER_SEC * 4
        for uid in [u for u, (_, ts) in _buckets.items() if ts < idle_cutoff]:
            _buckets.pop(uid, None)
    return True


def _rate_limited() -> web.Response:
    return web.json_response(
        {"error": "Too many requests — give the buddy a moment."},
        status=429,
        headers={"Retry-After": str(_RATE_RETRY_AFTER)},
    )


def _not_configured() -> web.Response:
    return web.json_response({"error": "Movie Buddy is not enabled"}, status=404)


def _disabled() -> web.Response:
    return web.json_response(
        {"error": "Movie Buddy is turned off — enable it in the Buddy tab first."},
        status=403,
    )


def _message_id(value) -> Optional[int]:
    try:
        return int(value) if value is not None else None
    except (TypeError, ValueError):
        return None


def _quota_retry_after() -> str:
    """Seconds until the UTC date rolls over and the daily quota resets."""
    from datetime import datetime, timedelta, timezone
    now = datetime.now(timezone.utc)
    midnight = (now + timedelta(days=1)).replace(hour=0, minute=0, second=0,
                                                 microsecond=0)
    return str(max(1, int((midnight - now).total_seconds())))


def _public_context(context: Optional[dict]) -> Optional[dict]:
    """Strip prompt-only metadata (underscore-prefixed) from the response."""
    if context is None:
        return None
    return {k: v for k, v in context.items() if not k.startswith("_")}


@routes.get("/api/app/buddy/prefs")
async def buddy_prefs_get(request: web.Request) -> web.Response:
    if not gemini.available():
        return _not_configured()
    uid = _uid(request)
    if uid is None:
        return web.json_response({"error": "unauthenticated"}, status=401)
    return web.json_response({
        "enabled": await buddy_store.get_enabled(uid),
        "spoilersAllowed": await buddy_store.get_spoilers_allowed(uid),
    })


@routes.post("/api/app/buddy/prefs")
async def buddy_prefs_set(request: web.Request) -> web.Response:
    if not gemini.available():
        return _not_configured()
    uid = _uid(request)
    if uid is None:
        return web.json_response({"error": "unauthenticated"}, status=401)
    try:
        body = await request.json()
    except Exception:
        body = {}
    if not isinstance(body, dict):
        body = {}
    enabled = body.get("enabled") is True
    if not await buddy_store.set_enabled(uid, enabled):
        return web.json_response(
            {"error": "Movie Buddy needs the database — try again shortly."},
            status=503,
        )
    if "spoilersAllowed" in body:
        if not await buddy_store.set_spoilers_allowed(uid, body.get("spoilersAllowed") is True):
            return web.json_response(
                {"error": "Movie Buddy needs the database — try again shortly."},
                status=503,
            )
    return web.json_response({
        "ok": True,
        "enabled": enabled,
        "spoilersAllowed": await buddy_store.get_spoilers_allowed(uid),
    })


@routes.post("/api/app/ai/buddy/chat")
async def buddy_chat(request: web.Request) -> web.Response:
    if not gemini.available():
        return _not_configured()
    uid = _uid(request)
    if uid is None:
        return web.json_response({"error": "unauthenticated"}, status=401)
    if not await buddy_store.get_enabled(uid):
        return _disabled()
    try:
        body = await request.json()
    except Exception:
        body = {}
    if not isinstance(body, dict):
        body = {}
    message = str(body.get("message") or "").strip()
    if not message or len(message) > _MESSAGE_CAP:
        return web.json_response(
            {"error": f"message must be 1-{_MESSAGE_CAP} characters"}, status=400,
        )
    # Validate the request BEFORE touching the quota — an invalid message
    # must not burn one of the daily messages. Every chat message calls
    # Gemini, so the burst bucket gates after validation too.
    if not await buddy_store.consume_daily(uid, Var.BUDDY_DAILY_LIMIT):
        return web.json_response(
            {"error": "Daily Movie Buddy limit reached — see you tomorrow."},
            status=429,
            headers={"Retry-After": _quota_retry_after()},
        )
    if not _take_token(uid):
        return _rate_limited()
    item_id = body.get("itemId")
    message_id = _message_id(body.get("messageId"))
    context = await buddy_context.resolve_context(uid, item_id, message_id)
    session_key = buddy_store.session_key_for(item_id, message_id)
    history = await buddy_store.get_history(uid, session_key)
    allow_spoilers = await buddy_store.get_spoilers_allowed(uid)
    system_instruction, contents = buddy_context.build_prompt(
        context, history, message, allow_spoilers=allow_spoilers,
    )

    # Function-call loop: the model may request up to
    # buddy_tools.max_calls_per_turn() tool runs per user message. Every tool
    # executes server-side against trusted state (the model only names the
    # tool and its args); results return as functionResponse parts. Any
    # tool failure feeds the model an error response so it can recover.
    data = None
    tool_results: list[dict] = []
    for _turn in range(buddy_tools.max_calls_per_turn() + 1):
        data = await gemini.generate_content(
            contents,
            model=Var.GEMINI_BUDDY_MODEL,
            timeout=45,
            system_instruction=system_instruction,
            tools=buddy_tools.declarations(),
            # Output cap: tools are read-only and user-scoped, so length is
            # not a jailbreak defence — the cap exists to bound cost. 1024
            # still fits the persona's "few sentences" default but stops
            # multi-item comparisons being cut mid-sentence.
            max_output_tokens=1024,
        )
        calls = _tool_calls(data)
        if not calls:
            break
        contents = contents + [data["candidates"][0]["content"]]
        responses = []
        for call_name, call_args in calls:
            if call_name in ("where_was_i", "my_taste"):
                try:
                    result = await (
                        buddy_tools.where_was_i(uid) if call_name == "where_was_i"
                        else buddy_tools.my_taste(uid)
                    )
                except Exception:
                    logging.exception("buddy_tools: %s failed uid=%d", call_name, uid)
                    result = {"error": "tool failed"}
            else:
                result = buddy_tools.execute(call_name, call_args, uid)
                if call_name == "search_catalogue":
                    tool_results.append(result)
            responses.append({
                "functionResponse": {
                    "name": call_name,
                    "response": {"result": result},
                },
            })
        contents.append({"role": "user", "parts": responses})
    if data is None:
        data = {}
    reply = _extract_reply(data)
    if not reply:
        # Never persist a dangling user message — the pair goes in atomically
        # only once a reply exists. Refund the daily message too: a Gemini
        # outage must not eat the user's quota for nothing.
        logging.warning("buddy_chat: no reply uid=%d session=%s (gemini failure or empty)", uid, session_key)
        await buddy_store.refund_daily(uid)
        return web.json_response(
            {"error": "The buddy couldn't think of a reply — try again."},
            status=502,
        )
    cards = _cards_from_tool_results(tool_results)
    await buddy_store.append_exchange(uid, session_key, message, reply, cards)
    return web.json_response({
        "reply": reply,
        "context": _public_context(context),
        **({"items": cards} if cards else {}),
    })


def _tool_calls(data: Optional[dict]) -> list[tuple[str, dict]]:
    """Extract functionCall parts from a generateContent response, or []."""
    try:
        parts = data["candidates"][0]["content"]["parts"]
    except (AttributeError, IndexError, KeyError, TypeError):
        return []
    calls = []
    for part in parts or []:
        call = (part or {}).get("functionCall") if isinstance(part, dict) else None
        if isinstance(call, dict) and call.get("name"):
            args = call.get("args")
            calls.append((str(call["name"]), args if isinstance(args, dict) else {}))
    return calls


def _cards_from_tool_results(collected: list[dict]) -> list[dict]:
    """Compact cards for titles the tools surfaced this turn.

    Only catalogue rows with a real SPA href become cards — the client
    renders them tappable, exactly like AI Picks rows.
    """
    cards = []
    seen_hrefs: set[str] = set()
    for result in collected:
        for row in (result or {}).get("results") or []:
            href = str(row.get("playHref") or "")
            if not href.startswith(("/series/", "/movie/", "/album/", "/books", "/play/")):
                continue
            if href in seen_hrefs:
                continue  # the model may repeat a search across turns
            seen_hrefs.add(href)
            kind = row.get("kind")
            if kind not in ("movie", "series", "album", "audio", "book"):
                continue
            cards.append({
                "title": row.get("title") or "",
                "kind": kind,
                "href": href,
                "posterUrl": row.get("poster") or "",
                "year": row.get("year"),
                "overview": row.get("overview") or "",
            })
            if len(cards) >= 8:
                return cards
    return cards


def _extract_reply(data: Optional[dict]) -> Optional[str]:
    """Pull the text out of a generateContent response, or None.

    A MAX_TOKENS finish means the reply was cut mid-sentence; it is still
    returned (better than nothing) but the truncation is logged so silent
    degradation is at least visible server-side.
    """
    try:
        parts = data["candidates"][0]["content"]["parts"]
        finish = (data["candidates"][0] or {}).get("finishReason")
        if finish == "MAX_TOKENS":
            logging.warning("buddy_chat: reply truncated at max_output_tokens")
        text = "".join(str(p.get("text", "")) for p in parts).strip()
        return text or None
    except (AttributeError, IndexError, KeyError, TypeError):
        return None


@routes.get("/api/app/ai/buddy/history")
async def buddy_history(request: web.Request) -> web.Response:
    if not gemini.available():
        return _not_configured()
    uid = _uid(request)
    if uid is None:
        return web.json_response({"error": "unauthenticated"}, status=401)
    if not await buddy_store.get_enabled(uid):
        return _disabled()
    session_key = buddy_store.session_key_for(
        request.query.get("itemId"), _message_id(request.query.get("messageId")),
    )
    return web.json_response(
        {"messages": await buddy_store.get_history(uid, session_key)},
    )


@routes.delete("/api/app/ai/buddy/history")
async def buddy_history_delete(request: web.Request) -> web.Response:
    """Clear one session (itemId/messageId given) or every session (bare)."""
    if not gemini.available():
        return _not_configured()
    uid = _uid(request)
    if uid is None:
        return web.json_response({"error": "unauthenticated"}, status=401)
    if not await buddy_store.get_enabled(uid):
        return _disabled()
    item_id = request.query.get("itemId")
    message_id = _message_id(request.query.get("messageId"))
    if item_id or message_id is not None:
        await buddy_store.delete_history(
            uid, buddy_store.session_key_for(item_id, message_id),
        )
    else:
        await buddy_store.delete_history(uid)
    # Idempotent clear: a store hiccup self-heals via the 90-day TTL, so the
    # response stays contract-simple.
    return web.json_response({"ok": True})
