"""Cross-episode intro detection via chromaprint audio fingerprinting.

Based on the approach proven by Jellyfin's Intro Skipper plugin, with two
deliberate divergences: shifts are found by scanning every alignment instead
of anchoring on exact point matches (cross-encode drift makes exact anchors
unreliable), and a run must be corroborated by a strict majority of siblings
before it is stored.

  1. Fingerprint the first 25% of every episode in a series (capped at
     10 minutes) with ``fpcalc -raw`` — raw uint32 points, 1 point ≈
     0.12384 s of audio.
  2. For every episode pair, scan every alignment shift and keep the longest
     run of points that agree within 6 of 32 Hamming bits (Jellyfin's
     ``MaximumFingerprintPointDifferences``). The *run* is what separates the
     shared theme from coincidental point matches.
  3. Snapping/validation: drop runs shorter than 15 s or longer than 150 s
     that start outside the fingerprinted window, snap the start to 0 when it
     lands within 5 s of the episode start, and snap the end to the first real
     silence (≥ 0.33 s below -50 dB, Jellyfin's defaults) where the theme stops
     and dialogue begins.
  4. Require a strict majority of siblings to place the run at the same offset
     *in each episode's own timeline* (±3 s) before storing it. The theme sits
     at a different absolute time in every episode (cold-open lengths differ),
     so agreement is voted per episode, never across episodes. Anything else →
     no intro recorded (honest absence).

Positions inside a ≥1 s stretch of identical fingerprint values (silence, a
black/static lead-in, a held tone) are excluded from matching: chromaprint
emits the same 32-bit point for such audio, so unrelated episodes would
otherwise "share" the whole stretch and store it as a recurring intro.

Silence is never used to *find* intros (theme music is loud); it only
refines where the theme ends. Manual admin edits win forever via
``intro_source == "manual"``.

Per-episode fingerprints are cached in the catalogue meta store (Mongo or
JSON), so re-sweeps only fingerprint newly indexed episodes.
"""

from __future__ import annotations

import asyncio
import logging
import os
import re
import subprocess
import time
from collections import defaultdict
from typing import Dict, List, Optional, Tuple

from main.utils import media_index
from main.utils.hls import internal_stream_url

log = logging.getLogger(__name__)

# Duration of one fingerprint point: chromaprint frames the audio at 11025 Hz
# with a 4096-sample frame and 2/3 overlap, so consecutive points are
# 4096 / (11025 * 3) ≈ 0.12384 s apart. Jellyfin intro-skipper computes the
# identical expression (ChromaprintConstants.SampleDuration). Point 0 is t=0 —
# there is no head offset; shifting a segment by 20 s / 40 s moves the match by
# exactly 161 / 322 points. Only the *tail* of the window loses points (the
# last ~2.7 s of audio yield none), which just shortens the window slightly.
POINT_SECONDS = 4096.0 / 11025.0 / 3.0
# Points "match" when ≤6 of 32 bits differ — Jellyfin intro-skipper's production
# value (MaximumFingerprintPointDifferences=6). Calibrated on real-library data:
# unrelated chromaprint points have median Hamming 15-16/32 (P(≤6) ≈ 0.4%), so 6
# bits separates shared audio from noise. Loose thresholds (18) compound 30-90s
# phantom runs across unrelated episodes (measured on Silicon Valley) because
# chromaprint points are smoothed/overlapping — adjacent points are correlated.
MATCH_HAMMING_BITS = 6
# Gaps up to ~3.5s inside a run are bridged (quiet intro passages, quantization
# wobble) — Jellyfin's MaximumTimeSkip, in points. Safe only because the 6-bit
# threshold makes chance matches rare (expected gap between noise matches
# ≈ 250 points); at looser thresholds a 27-point bridge chains noise runs.
MAX_GAP_POINTS = int(3.5 / POINT_SECONDS)
MIN_INTRO_POINTS = int(15 / POINT_SECONDS)   # 15 s
MAX_INTRO_POINTS = int(150 / POINT_SECONDS)  # 150 s
# Fingerprint this fraction of each episode (Jellyfin: first 25% or 10 min).
# INTRO_FP_WINDOW_CAP caps the per-episode audio window — lower it (e.g. 120)
# on memory/CPU-constrained deploys (Koyeb free) where streaming 10 min of
# audio per episode through ffmpeg starves the box and trips the timeout.
_WINDOW_CAP_SECONDS = float(os.environ.get("INTRO_FP_WINDOW_CAP", "600") or 600)
# Hard cap on the ffmpeg|fpcalc pipeline per episode. Must comfortably exceed
# the audio window: streaming 600 s of audio over a slow Telegram DC can take
# longer than the old fixed 180 s on a throttled CPU.
_FP_TIMEOUT_SECONDS = float(os.environ.get("INTRO_FP_TIMEOUT", "600") or 600)
# fpcalc needs a real file; stream via this command into stdout. -ac 2 -ar
# 44100 matches chromaprint's expected input.
_FPCALC = "fpcalc"

intro_state: dict = {
    "running": False,
    "done": 0,
    "total": 0,
    "series_done": 0,
    "intros_found": 0,
    "started_at": 0.0,
    "finished_at": 0.0,
    "error": "",
    # Per-series run (edit-modal "Auto-detect"): which series is being
    # fingerprinted and how many of its episodes are done, so the SPA
    # can show progress via /admin/status while the POST-based flow
    # runs in the background.
    "series_running": False,
    "series_key": "",
    "series_done_count": 0,
    "series_total": 0,
    "series_error": "",
}

# Per-series detect runs one at a time; waiters poll intro_state.
_series_lock = asyncio.Lock()


def state() -> dict:
    return dict(intro_state)


# ---------------------------------------------------------------- fingerprint

def _fingerprint_cache_key(message_id: int) -> str:
    # v3: fingerprints are stored as fpcalc's ``-raw`` decimal CSV (v2 stored
    # the default *compressed* payload, which the matcher cannot read).
    return f"intro_fp:v3:{message_id}"


def _decode_fingerprint(payload: str) -> List[int]:
    """Parse fpcalc's ``-raw`` FINGERPRINT payload — decimal uint32 CSV.

    fpcalc only emits this form with ``-raw``. Its default output is a
    delta/bit-packed encoding (base64) that is *not* a uint32 point array;
    feeding it to the matcher yields fewer, meaningless points and every
    reported timing is wrong, so reject anything that is not raw CSV.
    """
    s = payload.strip()
    if not s or not re.fullmatch(r"\d+(,\d+)*", s):
        raise ValueError("malformed raw fingerprint")
    return [int(x) for x in s.split(",")]


def _fingerprint_window_seconds(item) -> float:
    """How much of the episode head to fingerprint."""
    duration = int(item.duration or 0)
    if duration <= 0:
        return _WINDOW_CAP_SECONDS
    return min(max(duration * 0.25, 30.0), _WINDOW_CAP_SECONDS)


# ---------------------------------------------------------------- matching

# A point that repeats for this many consecutive positions (≈1 s) means the
# audio has no spectral movement there: silence, a black/static lead-in, a held
# tone. Chromaprint emits the *identical* 32-bit point for such audio, so two
# unrelated episodes "share" the entire stretch and it would be stored as a
# recurring intro — measured on a real series whose every episode opens with
# 19 s of static: 109 of 155 head points were the same value, while real
# content is ~96% distinct. Points inside such a stretch never match.
_DEGENERATE_RUN_POINTS = max(2, int(1.0 / POINT_SECONDS))
# Siblings must place the shared run within this many points of each other.
_CONSENSUS_POSITION_POINTS = int(3.0 / POINT_SECONDS)


def _degenerate_points(points: List[int]) -> List[bool]:
    """Mask the positions of any ≥1 s stretch of identical point values."""
    flags = [False] * len(points)
    run_start = 0
    for i in range(1, len(points) + 1):
        if i == len(points) or points[i] != points[run_start]:
            if i - run_start >= _DEGENERATE_RUN_POINTS:
                for j in range(run_start, i):
                    flags[j] = True
            run_start = i
    return flags


def _hamming(x: int, y: int) -> int:
    """Bit distance between two chromaprint points (32-bit words)."""
    return (x ^ y).bit_count()


def _longest_contiguous_match(a: List[int], b: List[int]) -> Tuple[int, int, int]:
    """Longest run where Hamming(a[i], b[i+shift]) ≤ threshold, over ALL
    shifts. Returns (run_points, a_start_points, shift).

    Design notes (empirically calibrated on real library episodes — Silo,
    One Piece):
    - Chromaprint points drift a few bits per point across encodes; exact
      or ±1-integer matching finds nothing (0 matches at the true shift).
      Measured on a real 6-episode season: Jellyfin's exact-match inverted
      index proposes ~120 candidate shifts per pair but MISSES the true shift
      on half of them, so its shift discovery cannot be adopted here.
    - Individual point thresholds can't separate signal from noise
      (matched ≈15/32 vs random ≈16/32). The *contiguous run* is the
      separator: at the true shift, sub-threshold points line up for
      tens of seconds; elsewhere runs are short.
    - Small gaps (≤ MAX_GAP_POINTS ≈ 3.5s — quiet intro passages, quant-
      ization wobble) are bridged: a single dropped point must not split
      or truncate the run. Bridged points count toward run length; the
      silence snap compensates the end.
    - Positions inside a degenerate (frozen-value) stretch never match, so
      silence cannot masquerade as shared audio (see _degenerate_points).
    - Brute-force scan over all shifts: O(len(a)·len(b)) Hamming ops per
      pair. ~1.4M ops for two 150s windows ≈ sub-second; series sweeps
      use short windows and this is simpler + more robust than Jellyfin's
      histogram optimization (their exact-match anchors don't survive
      cross-encode drift).
    """
    degenerate_a = _degenerate_points(a)
    degenerate_b = _degenerate_points(b)
    best = (0, 0, 0)
    for shift in range(-len(b) + 1, len(a)):
        run_best = run = best_start = 0
        gap = 0
        for i in range(len(a)):
            j = i + shift
            if (0 <= j < len(b) and not degenerate_a[i] and not degenerate_b[j]
                    and _hamming(a[i], b[j]) <= MATCH_HAMMING_BITS):
                run += 1 + gap
                gap = 0
                if run > run_best:
                    run_best, best_start = run, i - run + 1
            elif run and gap < MAX_GAP_POINTS:
                gap += 1  # tentative bridge — kept only if a match follows
            else:
                run = 0
                gap = 0
        if run_best > best[0]:
            best = (run_best, best_start, shift)
    return best


# Silence-snap parameters — Jellyfin intro-skipper's defaults
# (SilenceDetectionMaximumNoise / SilenceDetectionMinimumDuration) and the
# AdjustWindowInward / AdjustWindowOutward search window it scans around the
# matched end. Deliberately strict: a "silence" that is really a beat inside
# dialogue must not be mistaken for the theme's end.
_SILENCE_NOISE_DB = -50
_SILENCE_MIN_SECONDS = 0.33
_SNAP_INWARD_SECONDS = 5.0
_SNAP_OUTWARD_SECONDS = 2.0


def _snap_end_to_silence(stream_url: str, approx_end: float) -> float:
    """Move the intro's end to the first real silence near the matched end.

    Mirrors Jellyfin intro-skipper's end adjustment: scan
    ``[approx_end - 5 s, approx_end + 2 s]`` and take the first silence of at
    least 0.33 s below -50 dB. The search starts BEFORE the matched end because
    the matcher's run can over-extend past the theme into the following scene
    (contiguous noise), and it stops just after it so a quiet beat inside
    dialogue can never push the end further into the episode. Falls back to the
    matched end when nothing qualifies — the common case for a hard cut from
    theme music straight into dialogue.
    """
    search_start = max(0.0, approx_end - _SNAP_INWARD_SECONDS)
    scan_duration = approx_end + _SNAP_OUTWARD_SECONDS - search_start
    # argv list, never shell=True: stream_url is server-derived (loopback
    # hash+id) but quoting rules are one bug away from command injection.
    cmd = [
        "ffmpeg", "-hide_banner", "-nostats",
        "-ss", f"{search_start:.2f}",
        "-t", f"{scan_duration:.2f}",
        "-i", stream_url,
        "-af", f"silencedetect=noise={_SILENCE_NOISE_DB}dB:d={_SILENCE_MIN_SECONDS}",
        "-f", "null", "-",
    ]
    try:
        proc = subprocess.run(
            cmd, capture_output=True, text=True, timeout=60,
        )
        out = proc.stderr
    except Exception:
        log.exception("intro: silence scan failed; keeping the matched intro end")
        return approx_end
    for line in out.splitlines():
        if "silence_start" not in line:
            continue
        try:
            # silencedetect reports offsets relative to the input seek.
            candidate = search_start + float(line.split("silence_start:")[1].split()[0])
        except (ValueError, IndexError):
            break
        if search_start <= candidate <= approx_end + _SNAP_OUTWARD_SECONDS:
            return candidate
    return approx_end


def _fingerprint_sync(item) -> List[int]:
    """Synchronous bridge — detection runs inside a worker thread; ffmpeg
    subprocess work is coordinated via asyncio in the async sweep, but the
    pure matching helpers stay sync for testability."""
    cache_key = _fingerprint_cache_key(item.message_id)
    cached = None
    try:
        cached = _meta_store_get(cache_key)
    except Exception:
        pass
    if cached:
        try:
            points = _decode_fingerprint(str(cached))
            if points:
                return points
        except Exception:
            pass
    stream_url = internal_stream_url(item.secure_hash, item.message_id)
    window = int(_fingerprint_window_seconds(item))
    # Two argv-list subprocesses (never shell=True) — the old ffmpeg|fpcalc
    # shell pipe was the only shell-exec path in the codebase.
    # -raw is required: the default fpcalc output is a compressed bit-packed
    # encoding, not the uint32 point array the matcher (and POINT_SECONDS)
    # assume.
    wav_cmd = [
        "ffmpeg", "-hide_banner", "-loglevel", "error",
        "-i", stream_url,
        "-t", str(window), "-ac", "2", "-ar", "44100", "-f", "wav", "-",
    ]
    fpcalc_cmd = [_FPCALC, "-raw", "-length", str(window), "-"]
    try:
        wav_proc = subprocess.run(wav_cmd, capture_output=True, timeout=_FP_TIMEOUT_SECONDS)
        # Feed ffmpeg's wav bytes to fpcalc via stdin instead of a shell pipe.
        proc = subprocess.run(
            fpcalc_cmd, input=wav_proc.stdout, capture_output=True,
            timeout=_FP_TIMEOUT_SECONDS,
        )
    except subprocess.TimeoutExpired:
        raise RuntimeError(f"fpcalc timed out for bin:{item.message_id}")
    if wav_proc.returncode != 0:
        raise RuntimeError(f"fpcalc failed for bin:{item.message_id}")
    fp_line = next(
        (l for l in proc.stdout.decode(errors="replace").splitlines() if l.startswith("FINGERPRINT=")),
        "",
    )
    if not fp_line:
        raise RuntimeError(f"fpcalc produced no fingerprint for bin:{item.message_id}")
    payload = fp_line.split("=", 1)[1]
    try:
        if media_index._store_active():
            media_index_meta_set(cache_key, payload)
    except Exception:
        pass
    return _decode_fingerprint(payload)


def _meta_store_get(key: str):
    """Sync access to the meta store (used from worker threads).

    Motor clients bind their futures to the loop they were created on
    (the main loop), so a fresh ``asyncio.run`` here would fail with
    "attached to a different loop" — marshal to the captured main loop
    instead."""
    store = media_index._store
    if store is None:
        return None
    try:
        loop = asyncio.get_running_loop()
    except RuntimeError:
        loop = None
    if loop is not None:
        asyncio.ensure_future(store.get_meta(key))  # async context: skip caching
        return None
    if _main_loop is None or not _main_loop.is_running():
        # Only reachable when a sync caller bypasses detect_series_intros —
        # without the owning loop the Motor call cannot run anywhere.
        log.warning("intro: no main loop captured; meta read for %s skipped", key)
        return None
    # Worker thread: block until the main loop answers.
    try:
        return asyncio.run_coroutine_threadsafe(
            store.get_meta(key), _main_loop,
        ).result(timeout=60)
    except Exception:
        log.exception("intro: meta read for %s failed (marshal to main loop)", key)
        return None


def media_index_meta_set(key: str, value: str) -> None:
    store = media_index._store
    if store is None:
        return
    try:
        loop = asyncio.get_running_loop()
    except RuntimeError:
        loop = None
    if loop is not None:
        asyncio.ensure_future(store.set_meta(key, value))
        return
    if _main_loop is None or not _main_loop.is_running():
        log.warning("intro: no main loop captured; meta write for %s skipped", key)
        return
    try:
        asyncio.run_coroutine_threadsafe(
            store.set_meta(key, value), _main_loop,
        ).result(timeout=60)
    except Exception:
        log.exception("intro: meta write for %s failed (marshal to main loop)", key)


_main_loop: Optional[asyncio.AbstractEventLoop] = None


async def detect_series_intros(episodes: list) -> Dict[int, Tuple[float, float]]:
    """Async entry — capture the loop that owns the Motor client, then
    run the sync pipeline in a worker thread."""
    global _main_loop
    _main_loop = asyncio.get_running_loop()
    return await asyncio.to_thread(detect_series_intros_sync, episodes)


async def detect_series_intros_async(series_key: str, episodes: list) -> None:
    """Background per-series detection. Updates ``intro_state["series_*"]``
    so the SPA edit modal can poll /admin/status for live progress and the
    outcome (intros_found > 0, series_error, or neither)."""
    if _series_lock.locked():
        raise RuntimeError("already running")
    async with _series_lock:
        st = intro_state
        st.update(
            series_running=True, series_key=series_key,
            series_done_count=0, series_total=len(episodes), series_error="",
        )
        try:
            results = await detect_series_intros(episodes)
        except Exception as exc:
            st["series_error"] = str(exc) or type(exc).__name__
            log.exception("intro: per-series sweep failed for %s", series_key)
            return
        finally:
            st["series_running"] = False
            st["series_key"] = ""
        applied = 0
        for mid, (start, end) in results.items():
            item = media_index.get_item(mid)
            if item is None:
                continue
            item.intro_start = start
            item.intro_end = end
            item.intro_source = "auto"
            await media_index._store_upsert(item)
            applied += 1
        async with media_index._lock:
            media_index._persist_unlocked()
        st["series_done_count"] = applied


# ---------------------------------------------------------------- sweep

def _series_with_multiple_episodes() -> Dict[str, list]:
    """Visible video episodes grouped per series AND season (intros change
    between seasons — cross-season matching dilutes consensus and mutes
    detection). Key is f"{series_key}#s{season}"; ≥2 episodes per bucket."""
    buckets: Dict[str, list] = defaultdict(list)
    for it in media_index._items.values():
        if it.hidden or (it.media_kind or "") != "video":
            continue
        if getattr(it, "series_key", "") and getattr(it, "intro_source", "") != "manual":
            buckets[f"{it.series_key}#s{it.season}"].append(it)
    return {k: v for k, v in buckets.items() if len(v) >= 2}


async def detect_all_intros() -> dict:
    """Sweep every multi-episode series. Same contract as probe_all_missing."""
    if intro_state["running"]:
        return {"already_running": True}
    series_map = _series_with_multiple_episodes()
    total_eps = sum(len(v) for v in series_map.values())
    intro_state.update(
        running=True, done=0, total=total_eps, series_done=0, intros_found=0,
        started_at=time.time(), finished_at=0.0, error="",
    )
    try:
        for series_key, episodes in series_map.items():
            try:
                results = await detect_series_intros(episodes)
            except Exception:
                log.exception("intro: series sweep failed for %s", series_key)
                results = {}
            for mid, (start, end) in results.items():
                item = media_index.get_item(mid)
                if item is None:
                    continue
                item.intro_start = start
                item.intro_end = end
                item.intro_source = "auto"
                intro_state["intros_found"] += 1
            intro_state["done"] += len(episodes)
            intro_state["series_done"] += 1
            async with media_index._lock:
                media_index._persist_unlocked()
            for mid in results:
                item = media_index.get_item(mid)
                if item is not None:
                    await media_index._store_upsert(item)
    except Exception as exc:
        intro_state["error"] = str(exc)
        log.exception("intro: sweep failed")
    finally:
        intro_state["running"] = False
        intro_state["finished_at"] = time.time()
    return {"done": intro_state["done"], "intros_found": intro_state["intros_found"]}


def detect_series_intros_sync(episodes: list) -> Dict[int, Tuple[float, float]]:
    """Thread entry: runs fingerprint subprocesses + matching synchronously."""
    results: Dict[int, Tuple[float, float]] = {}
    fingerprints: Dict[int, List[int]] = {}
    for ep in episodes:
        try:
            fingerprints[ep.message_id] = _fingerprint_sync(ep)
        except Exception as exc:
            log.info("intro: fingerprint failed for bin:%s — %s", ep.message_id, exc)
    if len(fingerprints) < 2:
        return results
    # Manual episodes (intro_source == "manual") anchor matches for their
    # siblings — without them, a series where an admin pinned one episode
    # by hand would leave the rest undetectable — but they never receive
    # auto results (their admin-set bounds always win).
    manual_ids = {
        ep.message_id for ep in episodes
        if getattr(ep, "intro_source", "") == "manual"
    }
    episodes_by_id = {ep.message_id: ep for ep in episodes}
    ids = list(fingerprints)

    # Per-episode vote, judged in that episode's OWN timeline. Each pair's run
    # is already expressed in the first episode's timeline, so every sibling
    # proposes a position for this episode and the recurring theme is the
    # position most siblings agree on.
    #
    # Agreement must be judged per episode, never by comparing absolute starts
    # across episodes: the same theme sits at a different absolute offset in
    # every episode (cold-open lengths differ), which is exactly what the shift
    # compensates for. Comparing absolute starts rejected every real intro in
    # any series whose cold opens vary — measured on a real 6-episode season
    # whose shared 40 s opening sits at 35/64/80/98/127 s.
    proposals: Dict[int, List[Tuple[int, int]]] = {}  # mid -> [(run_pts, a_start_pts)]
    for mid in ids:
        if mid in manual_ids:
            continue
        found = []
        for other in ids:
            if other == mid:
                continue
            run, a_start, _shift = _longest_contiguous_match(fingerprints[mid], fingerprints[other])
            if MIN_INTRO_POINTS <= run <= MAX_INTRO_POINTS:
                found.append((run, a_start))
        proposals[mid] = found

    consensus_min = (len(ids) - 1) // 2 + 1  # strict majority of siblings
    for mid, found in proposals.items():
        if not found:
            continue
        # The run the most siblings agree on (±3 s of start position); ties go
        # to the longer run. Length is not part of the vote: a pair's run
        # boundaries wander by a few seconds with encode/tail differences,
        # while the position is what identifies the recurring segment.
        winner = max(found, key=lambda c: (
            sum(1 for _r, s in found if abs(s - c[1]) <= _CONSENSUS_POSITION_POINTS),
            c[0],
        ))
        agreeing = sorted(c for c in found if abs(c[1] - winner[1]) <= _CONSENSUS_POSITION_POINTS)
        if len(agreeing) + 1 < max(2, consensus_min) and len(ids) >= 3:
            log.info(
                "intro: bin:%s best run %.1fs @ %.1fs confirmed by %d/%d siblings — rejected as noise",
                mid, winner[0] * POINT_SECONDS, winner[1] * POINT_SECONDS,
                len(agreeing), len(ids) - 1,
            )
            continue
        # Store the median-length agreeing run so one pair's over-extended
        # boundary does not set the intro's end for the whole season.
        run, a_start = agreeing[len(agreeing) // 2]
        episode = episodes_by_id[mid]
        start = a_start * POINT_SECONDS
        end = (a_start + run) * POINT_SECONDS
        if start > _fingerprint_window_seconds(episode) * 0.9:
            continue
        if start <= 5:
            start = 0.0
        end = _snap_end_to_silence(
            internal_stream_url(episode.secure_hash, mid), end,
        )
        if end - start < 15:
            continue
        results[mid] = (round(start, 2), round(end, 2))
    return results
