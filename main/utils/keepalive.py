import asyncio
import logging
import aiohttp
from main import Var


async def ping_server():
    sleep_time = Var.PING_INTERVAL
    while True:
        await asyncio.sleep(sleep_time)
        try:
            async with aiohttp.ClientSession(
                timeout=aiohttp.ClientTimeout(total=10)
            ) as session:
                async with session.get(Var.URL) as resp:
                    logging.info("Pinged server with response: %s", resp.status)
        except asyncio.TimeoutError:
            logging.warning("Couldn't connect to the site URL..!")
        except Exception:
            logging.exception("Keepalive ping failed")


async def warm_hub_shelves():
    """Pre-warm the hub's optional-shelf caches (top plays, trending).

    Both shelves live behind 1-2.5 s request budgets; a cold Mongo
    aggregation on a slow link blew those budgets on nearly every hub
    load, so the shelves silently vanished. The first pass runs
    immediately at boot (callers spawn this after the catalogue store is
    connected) so the very first hub request of a deployment hits warm
    caches instead of racing it; afterwards the loop refreshes well
    outside any request.
    """
    from main.utils import trending, wh_store
    while True:
        try:
            await wh_store.get_top_plays(40)
        except Exception:
            logging.exception("hub warmer: top plays refresh failed")
        try:
            await trending.get_trending()
        except Exception:
            logging.exception("hub warmer: trending refresh failed")
        await asyncio.sleep(900)


async def warm_tmdb_image_cache():
    """Re-fetch the TMDB image-proxy cache entries most likely to be
    requested first (posters/backdrops of the landing shelves + heroes).

    The proxy caches upstream image bytes for 24 h in-process, so every
    deploy refetches each visible poster from image.tmdb.org once —
    with the CDN latency stacked onto the first page load. Warming the
    landing set at boot moves that cost off the user's first request.
    Silent no-op when the catalogue is empty (fresh install) or TMDB
    is not configured.
    """
    from main.utils import media_index
    try:
        hero_items = await media_index.pick_heroes_async()
        shelf_items = [
            item
            for shelf in await media_index.shelves_async()
            for item in (shelf.get("items") or [])
        ]
        cards = hero_items + shelf_items
    except Exception:
        logging.exception("tmdb warmer: building landing card set failed")
        return
    poster_paths: list[str] = []
    backdrop_paths: list[str] = []
    for card in cards:
        item = getattr(card, "poster_item", card)
        poster = getattr(item, "poster_path", "")
        if poster and poster not in poster_paths:
            poster_paths.append(poster)
        backdrop = getattr(item, "backdrop_path", "")
        if backdrop and backdrop not in backdrop_paths:
            backdrop_paths.append(backdrop)
    if not poster_paths and not backdrop_paths:
        return
    from main.server.tmdb_images import warm_image_cache
    # Warm exactly the sizes the landing payload serves: poster srcset
    # (w185/w342/w500, spa_routes._POSTER_SRCSET_SIZES) and hero backdrops
    # (w1280). The proxy cache is keyed (size, path), so warming one size
    # says nothing about the others.
    await asyncio.gather(
        warm_image_cache(poster_paths, size="w185"),
        warm_image_cache(poster_paths, size="w342"),
        warm_image_cache(poster_paths, size="w500"),
        warm_image_cache(backdrop_paths, size="w1280"),
        return_exceptions=True,
    )


def warm_catalogue_caches():
    """Fire-and-forget boot warmup of every landing-path cache.

    Called once the catalogue store is connected, on leader AND replicas
    (all the caches warmed here are per-process; every replica pays the
    cold cost on its own first hub request otherwise).
    """
    from main.server import spa_routes
    _spawn_warm(warm_hub_shelves())
    _spawn_warm(warm_tmdb_image_cache())
    # Landing payload: one build of the anonymous shelves payload so the
    # first anonymous visitor gets a cache hit instead of the full
    # pipeline. Uses the same cache key the request path computes.
    async def _warm_landing():
        try:
            await spa_routes.warm_landing_payload()
        except Exception:
            logging.exception("landing warmer: build failed")
    _spawn_warm(_warm_landing())


def _spawn_warm(coro) -> None:
    task = asyncio.create_task(coro)
    _warm_tasks.add(task)
    task.add_done_callback(_warm_tasks.discard)


_warm_tasks: set[asyncio.Task] = set()
