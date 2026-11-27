"""
On-demand HLS pipeline.

Each `<video>` request hits a manifest endpoint that returns a static M3U8
listing N segments. The browser then fetches each segment from a segment
endpoint, which spawns ffmpeg on demand, seeks into the source file (served
by our own /{hash}{id} route via HTTP), and streams an MPEG-TS chunk back.

Inputs come from Telegram. Browser-safe H.264 video is transmuxed (`-c copy`)
while other video codecs are encoded to H.264 on demand. This keeps common
MKVs cheap while allowing the web player to handle ordinary HEVC, AV1, VP9,
VC-1, and MPEG-2 uploads too.
"""

from __future__ import annotations

import asyncio
import json
import logging
import math
import os
import re
import time
from dataclasses import dataclass, field
from typing import Dict, List, Optional, Tuple

from main.vars import Var


# Target segment length. 6s is HLS-standard and works well with most encoders.
SEGMENT_SECONDS = 6

# Cache codec/duration probes for an hour — the source file never changes.
PROBE_TTL = 60 * 60

# Hard cap on ffprobe/ffmpeg metadata runs. ffprobe's own -timeout only
# covers its network read; without an asyncio-level bound a hung probe
# leaks a subprocess and — while its per-file lock is held — deadlocks
# every later request for the same media.
SUBPROCESS_TIMEOUT = 25.0

# Extracting an embedded subtitle track means ffmpeg demuxes the WHOLE file
# sequentially over the Telegram-streamed loopback source (no fast seek to
# a text stream) — genuinely "can take minutes" per _extract_vtt_cached's
# own docstring, unlike the metadata-only probe/thumbnail runs above.
# Scale with file size: extraction is a full sequential demux, so a 1.8 GB
# file at ~5 MB/s loopback throughput needs ~6 minutes — a fixed timeout
# killed ffmpeg mid-run, and every retry restarted from byte 0 (the captions
# endpoint then 503'd forever on big files). 90s floor covers small files'
# startup + Telegram cold reads; ~2.5 MB/s sustained rate assumed on top.
SUBTITLE_EXTRACT_BASE_TIMEOUT = 90.0
SUBTITLE_EXTRACT_BYTES_PER_SECOND = 2.5 * 1024 * 1024


def subtitle_extract_timeout(file_size: int) -> float:
    """Seconds ffmpeg may take to demux the whole file for subtitle extraction."""
    return SUBTITLE_EXTRACT_BASE_TIMEOUT + file_size / SUBTITLE_EXTRACT_BYTES_PER_SECOND

# Cap concurrent ffmpeg subprocesses so a free-tier instance can't be DOSed
# into oblivion by a handful of viewers all hitting "play" at once.
MAX_CONCURRENT_SEGMENTS = int(os.environ.get("HLS_MAX_CONCURRENT", "2"))

# Audio codecs browsers can play natively in HLS without re-encoding.
# AAC and MP3 are universal in MSE; AC3/EAC3 don't play in Chrome/Firefox so
# we transcode those to AAC when serving HLS.
BROWSER_AUDIO_OK = {"aac", "mp3", "mp2"}

# Text-based subtitle codecs we can transcode to WebVTT. Image-based ones
# (hdmv_pgs_subtitle, dvd_subtitle, dvb_subtitle) can't convert to text —
# they're demuxed raw (.sup) and rendered client-side on a canvas.
SUB_TEXT_CODECS = {"subrip", "srt", "ass", "ssa", "mov_text", "webvtt", "text"}
SUB_IMAGE_CODECS = {"hdmv_pgs_subtitle", "dvd_subtitle", "dvb_subtitle"}

# Map ISO 639-2 codes (what ffprobe gives) to ISO 639-1 (what HTML expects).
_LANG_3_TO_2 = {
    "eng": "en", "tam": "ta", "hin": "hi", "tel": "te", "mal": "ml",
    "kan": "kn", "ben": "bn", "mar": "mr", "guj": "gu", "pan": "pa",
    "urd": "ur", "spa": "es", "fre": "fr", "fra": "fr", "ger": "de",
    "deu": "de", "ita": "it", "jpn": "ja", "kor": "ko", "chi": "zh",
    "zho": "zh", "rus": "ru", "ara": "ar", "por": "pt", "nld": "nl",
    "dut": "nl", "pol": "pl", "tur": "tr", "swe": "sv", "nor": "no",
    "dan": "da", "fin": "fi",
}

_LANG_LABEL = {
    "en": "English", "ta": "Tamil", "hi": "Hindi", "te": "Telugu",
    "ml": "Malayalam", "kn": "Kannada", "bn": "Bengali", "mr": "Marathi",
    "gu": "Gujarati", "pa": "Punjabi", "ur": "Urdu", "es": "Spanish",
    "fr": "French", "de": "German", "it": "Italian", "ja": "Japanese",
    "ko": "Korean", "zh": "Chinese", "ru": "Russian", "ar": "Arabic",
    "pt": "Portuguese", "nl": "Dutch", "pl": "Polish", "tr": "Turkish",
    "sv": "Swedish", "no": "Norwegian", "da": "Danish", "fi": "Finnish",
}


@dataclass(frozen=True)
class AudioTrack:
    """One audio stream available for selection."""
    index: int        # ffmpeg 0:a:index
    codec: str
    language: str     # ISO 639-1, may be ""
    label: str        # human-readable e.g. "Tamil", "English"


@dataclass(frozen=True)
class SubtitleTrack:
    """One text-based subtitle stream available for WebVTT extraction."""
    index: int          # ffmpeg -map 0:s:index
    codec: str
    language: str       # ISO 639-1, may be ""
    label: str          # human-readable, e.g. "English"
    image_based: bool = False  # PGS/DVB — served as raw .sup for client-side canvas rendering


@dataclass(frozen=True)
class ProbeResult:
    duration: float
    video_codec: Optional[str]
    audio_codec: Optional[str]
    pix_fmt: str = ""
    subtitles: Tuple[SubtitleTrack, ...] = ()
    audio_tracks: Tuple[AudioTrack, ...] = ()
    # Music metadata from format tags (populated for audio files)
    music_title: str = ""
    music_artist: str = ""
    music_album: str = ""
    music_track: Optional[int] = None

    @property
    def hls_compatible(self) -> bool:
        # ffmpeg can decode and re-encode most ordinary source codecs. The
        # remaining failures (DRM, corrupt input, unsupported build) are
        # surfaced by the segment route instead of being guessed from a small
        # allow-list here.
        return self.duration > 0 and self.video_codec is not None

    # Video codecs that are browser-decodable AND MP4-muxable, so the HLS
    # rendition can remux them (-c copy) into fMP4 segments instead of
    # paying for a libx264 re-encode. VP9 inside MKV was previously forced
    # through a full transcode because MP4 rejects VP9 in the *container*
    # handoff — but the HLS output itself is fragmented MP4, so copy works.
    FMP4_COPY_VIDEO_CODECS = frozenset({"h264", "vp9", "av1"})

    @property
    def remux_fmp4(self) -> bool:
        """Serve as copied fMP4 segments (no video re-encode).

        True for browser-decodable, MP4-muxable video codecs at 8-bit depth.
        10-bit variants of these codecs still need the AVC transcode path:
        no browser MSE pipeline handles them natively.
        """
        if self.video_codec not in self.FMP4_COPY_VIDEO_CODECS:
            return False
        pix_fmt = self.pix_fmt.lower()
        return not any(hint in pix_fmt for hint in ("10le", "10be", "p010", "p012", "12le"))

    @property
    def needs_video_transcode(self) -> bool:
        """Whether this video needs browser-safe AVC output rather than copy."""
        return not self.remux_fmp4

    @property
    def segment_count(self) -> int:
        return max(1, math.ceil(self.duration / SEGMENT_SECONDS))


def selected_audio_codec(probe_result: ProbeResult, audio_index: int) -> Optional[str]:
    """Return the codec for the requested audio stream (not always track 0)."""
    if 0 <= audio_index < len(probe_result.audio_tracks):
        return probe_result.audio_tracks[audio_index].codec
    return probe_result.audio_codec


_probe_cache: Dict[int, Tuple[float, ProbeResult]] = {}
_probe_locks: Dict[int, asyncio.Lock] = {}
_segment_semaphore: Optional[asyncio.Semaphore] = None

# Toggled to False the first time ffprobe/ffmpeg fails to launch with
# FileNotFoundError — typically because the deploy is on a buildpack that
# didn't install ffmpeg. Diagnostic only (visible in crashes/logs); the
# routes handle the missing-binary error per-request.
_ffmpeg_available: bool = True


def _semaphore() -> asyncio.Semaphore:
    # Lazy-init so we always bind to the running loop, not the import-time one.
    global _segment_semaphore
    if _segment_semaphore is None:
        _segment_semaphore = asyncio.Semaphore(MAX_CONCURRENT_SEGMENTS)
    return _segment_semaphore


def internal_stream_url(secure_hash: str, message_id: int) -> str:
    """The loopback URL our own byte-stream route serves. ffmpeg fetches this
    instead of going through the public load balancer."""
    return f"http://127.0.0.1:{Var.PORT}/{secure_hash}{message_id}"


async def probe(message_id: int, source_url: str) -> ProbeResult:
    """Return cached (or freshly probed) duration + codec metadata for the
    message. Concurrent callers for the same message share one ffprobe."""
    now = time.monotonic()
    cached = _probe_cache.get(message_id)
    if cached and (now - cached[0]) < PROBE_TTL:
        return cached[1]

    lock = _probe_locks.setdefault(message_id, asyncio.Lock())
    async with lock:
        # Re-check after acquiring the lock — another coroutine may have
        # already filled the cache while we were waiting.
        cached = _probe_cache.get(message_id)
        if cached and (time.monotonic() - cached[0]) < PROBE_TTL:
            return cached[1]

        result = await _run_ffprobe(source_url)
        # Only cache successful probes. A failed probe (duration=0, no codec)
        # is usually transient (server starting up, loopback contention) —
        # caching it for an hour would lock the item out of codec info.
        #
        # A video with a valid duration but NO audio stream is almost always a
        # truncated cold read (real movies have audio). Its subtitle/audio
        # lists are unreliable, so don't cache it — otherwise captions stay
        # missing for a full PROBE_TTL hour until the entry expires. Re-probing
        # next request (once the skeleton cache is warm) recovers the tracks.
        # ponytail: audio-less heuristic; a genuinely silent video just re-probes each view.
        incomplete = bool(result.video_codec) and result.audio_codec is None and result.duration > 0
        if (result.duration > 0 or result.video_codec) and not incomplete:
            now = time.monotonic()
            _probe_cache[message_id] = (now, result)
        # Purge expired cache entries and orphaned locks on EVERY probe, not
        # only successes — otherwise a burst of failed probes (server start,
        # cold skeleton cache) accumulates locks for the life of the process.
        now = time.monotonic()
        expired = [mid for mid, (ts, _) in _probe_cache.items()
                   if now - ts > PROBE_TTL]
        for mid in expired:
            _probe_cache.pop(mid, None)
        # Remove locks for IDs absent from the cache, keeping any lock that
        # another coroutine may currently be holding (it was just handed out
        # by setdefault above).
        stale_locks = [mid for mid in _probe_locks
                       if mid not in _probe_cache
                       and mid != message_id
                       and not _probe_locks[mid].locked()]
        for mid in stale_locks:
            _probe_locks.pop(mid, None)
        return result


def _normalise_lang(raw: Optional[str]) -> str:
    if not raw:
        return ""
    raw = raw.lower().strip()
    if len(raw) == 2:
        return raw
    return _LANG_3_TO_2.get(raw, "")


# Patterns that indicate an audio stream title is a release-group watermark
# or codec metadata rather than a human-readable language name. When matched,
# the title is discarded and we fall through to language code → Track N.
_JUNK_TITLE_RE = re.compile(
    r"www\."            # URL fragment
    r"|\.\w{2,6}\s*[-–]"  # domain extension followed by separator (e.g. .nexus -)
    r"|\w{3,}\.[a-z]{2,4}\b"  # bare domain token, e.g. HDHub4u.Ag, site.com
    r"|\[\s*\w"         # bracket-wrapped codec/bitrate info, e.g. [AAC 2.0 - 64Kbps]
    r"|\d+\s*[Kk]bps"  # bare bitrate string
    r"|^\s*und\s*$"     # "und" = undefined language code
    r"|@\w+"            # Telegram/social handle promo (e.g. "Join -> @Filmbox_Studios")
    r"|->\s*@",         # arrow-then-handle variant
    re.IGNORECASE,
)


def _label_for(lang: str, title: Optional[str], index: int) -> str:
    # Reject titles that look like release watermarks or codec metadata.
    if title and not _JUNK_TITLE_RE.search(title):
        return title.strip()
    if lang and lang in _LANG_LABEL:
        return _LANG_LABEL[lang]
    if lang and lang not in ("und", "---"):
        return lang.upper()
    return f"Track {index + 1}"


async def _finish_subprocess(proc) -> None:
    """Kill and reap a hung subprocess (best-effort, never raises)."""
    try:
        proc.kill()
    except ProcessLookupError:
        pass
    try:
        await proc.wait()
    except Exception:
        pass


async def _run_ffprobe(source_url: str) -> ProbeResult:
    global _ffmpeg_available
    args = [
        "ffprobe",
        "-v", "error",
        # Match the reconnect handling used by grab_thumbnail — without these
        # flags, our 206-with-only-the-skeleton-head response would cause
        # ffprobe to hit EOF mid-parse on files that need more than 2 MB.
        "-reconnect", "1",
        "-reconnect_at_eof", "1",
        "-reconnect_streamed", "1",
        "-reconnect_delay_max", "5",
        # Also pull tags so we know the subtitle's language + title,
        # and format_tags for music metadata (artist, album, track).
        "-show_entries",
        "format=duration:format_tags=title,artist,album_artist,album,track:stream=index,codec_type,codec_name,pix_fmt:stream_tags=language,title",
        "-of", "json",
        "-timeout", "15000000",  # 15s connect/read timeout in microseconds
        source_url,
    ]
    try:
        proc = await asyncio.create_subprocess_exec(
            *args, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE
        )
    except FileNotFoundError:
        _ffmpeg_available = False
        logging.warning(
            "ffprobe not installed on the deploy image; HLS disabled. "
            "Install ffmpeg (Dockerfile already does this) and redeploy."
        )
        return ProbeResult(duration=0.0, video_codec=None, audio_codec=None)
    try:
        stdout, stderr = await asyncio.wait_for(
            proc.communicate(), timeout=SUBPROCESS_TIMEOUT
        )
    except asyncio.TimeoutError:
        await _finish_subprocess(proc)
        logging.warning(
            "ffprobe timed out after %ss for %s", SUBPROCESS_TIMEOUT, source_url
        )
        return ProbeResult(duration=0.0, video_codec=None, audio_codec=None)
    except asyncio.CancelledError:
        await _finish_subprocess(proc)
        raise
    if proc.returncode != 0:
        logging.warning("ffprobe failed (%s): %s", proc.returncode, stderr.decode()[:300])
        return ProbeResult(duration=0.0, video_codec=None, audio_codec=None)

    try:
        data = json.loads(stdout.decode())
    except json.JSONDecodeError:
        logging.warning("ffprobe returned non-JSON: %s", stdout[:200])
        return ProbeResult(duration=0.0, video_codec=None, audio_codec=None)

    fmt = data.get("format", {}) or {}
    duration = float(fmt.get("duration", 0) or 0)
    fmt_tags = fmt.get("tags", {}) or {}

    def _tag(key):
        # Tags may be uppercase or lowercase depending on the container
        return (fmt_tags.get(key) or fmt_tags.get(key.upper()) or "").strip()

    music_artist = _tag("artist") or _tag("album_artist")
    music_album = _tag("album")
    music_title = _tag("title")
    track_raw = _tag("track")  # may be "3" or "3/12"
    music_track = None
    if track_raw:
        try:
            music_track = int(track_raw.split("/")[0])
        except ValueError:
            pass

    video_codec = None
    audio_codec = None
    pix_fmt = ""
    subtitle_tracks: List[SubtitleTrack] = []
    audio_tracks_list: List[AudioTrack] = []
    sub_index = 0   # the Nth subtitle stream (for ffmpeg's -map 0:s:N)
    audio_index = 0  # the Nth audio stream (for ffmpeg's -map 0:a:N)

    for stream in data.get("streams", []):
        ctype = stream.get("codec_type")
        cname = stream.get("codec_name")
        if ctype == "video" and video_codec is None:
            video_codec = cname
            pix_fmt = stream.get("pix_fmt") or ""
        elif ctype == "audio":
            tags = stream.get("tags", {}) or {}
            lang = _normalise_lang(tags.get("language"))
            title = (tags.get("title") or "").strip() or None
            if audio_codec is None:
                audio_codec = cname
            audio_tracks_list.append(AudioTrack(
                index=audio_index,
                codec=cname or "",
                language=lang,
                label=_label_for(lang, title, audio_index),
            ))
            audio_index += 1
        elif ctype == "subtitle":
            text_based = cname in SUB_TEXT_CODECS
            tags = stream.get("tags", {}) or {}
            lang = _normalise_lang(tags.get("language"))
            title = (tags.get("title") or "").strip() or None
            # Text codecs become WebVTT; image codecs (PGS/DVB) are kept so
            # the player can render them client-side from a raw .sup demux.
            if text_based or cname in SUB_IMAGE_CODECS:
                subtitle_tracks.append(SubtitleTrack(
                    index=sub_index,
                    codec=cname or "",
                    language=lang,
                    label=_label_for(lang, title, sub_index),
                    image_based=not text_based,
                ))
            sub_index += 1

    return ProbeResult(
        duration=duration,
        video_codec=video_codec,
        audio_codec=audio_codec,
        pix_fmt=pix_fmt,
        subtitles=tuple(subtitle_tracks),
        audio_tracks=tuple(audio_tracks_list),
        music_title=music_title,
        music_artist=music_artist,
        music_album=music_album,
        music_track=music_track,
    )


# Cap parallel ffmpeg thumbnail grabs separately from segment generation —
# a freshly-loaded hub can fire 24 thumb requests at once, and each grab
# launches its own ffmpeg.
MAX_CONCURRENT_THUMBS = int(os.environ.get("THUMB_MAX_CONCURRENT", "3"))
_thumb_semaphore: Optional[asyncio.Semaphore] = None


def _thumb_sem() -> asyncio.Semaphore:
    global _thumb_semaphore
    if _thumb_semaphore is None:
        _thumb_semaphore = asyncio.Semaphore(MAX_CONCURRENT_THUMBS)
    return _thumb_semaphore


async def grab_thumbnail(source_url: str, duration: float = 0.0, seek: float = 1.0,
                         is_audio: bool = False) -> Optional[bytes]:
    """Grab a single JPEG frame from a video, or APIC art from audio.

    Used by /thumb/* when Telegram's own thumbnail is missing.

    Video: input-seek (``-ss`` before ``-i``) jumps to the seek position via the
    MOOV index, reading ~100 KB total. Output-side seek would read megabytes.

    Audio: do NOT use ``-ss``. Even ``-ss 0.0`` is an input-seek that maps
    timestamp 0.0 s to the first audio frame (after the ID3 header), sending
    a Range request that skips past the APIC entirely. Instead, open the URL
    from byte 0 (no ``-ss``) and use ``-map 0:v:0`` to explicitly select the
    embedded cover-art stream. The skeleton head (2 MB) covers any realistic
    APIC size; ffmpeg exits after extracting the single image.
    """
    _common = [
        "ffmpeg",
        "-hide_banner", "-loglevel", "error",
        "-timeout", "45000000",
        "-reconnect", "1",
        "-reconnect_at_eof", "1",
        "-reconnect_streamed", "1",
        "-reconnect_delay_max", "5",
        "-fflags", "+ignidx+igndts+discardcorrupt",
        "-err_detect", "ignore_err",
    ]
    if is_audio:
        args = [
            *_common,
            "-i", source_url,
            "-map", "0:v:0",     # explicitly select APIC stream
            "-frames:v", "1",
            "-vf", "scale=512:512:force_original_aspect_ratio=decrease:flags=bicubic",
            "-pix_fmt", "yuvj420p",
            "-q:v", "3",
            "-f", "image2pipe",
            "-vcodec", "mjpeg",
            "-",
        ]
    else:
        args = [
            *_common,
            "-ss", f"{seek:.2f}",
            "-i", source_url,
            "-frames:v", "1",
            "-q:v", "2",
            "-vf", "scale=640:-2",
            "-f", "image2pipe",
            "-vcodec", "mjpeg",
            "-",
        ]
    async with _thumb_sem():
        proc = None
        try:
            proc = await asyncio.create_subprocess_exec(
                *args,
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.PIPE,
            )
            stdout, stderr = await asyncio.wait_for(proc.communicate(), timeout=60)
        except asyncio.TimeoutError:
            if proc is not None and proc.returncode is None:
                try:
                    proc.kill()
                    await proc.wait()
                except ProcessLookupError:
                    pass
                except Exception:
                    logging.debug("thumbnail ffmpeg kill failed", exc_info=True)
            logging.warning("thumbnail grab timed out for %s", source_url)
            return None
        except Exception:
            if proc is not None and proc.returncode is None:
                try:
                    proc.kill()
                    await proc.wait()
                except ProcessLookupError:
                    pass
                except Exception:
                    logging.debug("thumbnail ffmpeg kill failed", exc_info=True)
            logging.exception("thumbnail grab failed for %s", source_url)
            return None
    if proc.returncode != 0 or not stdout:
        stderr_text = (stderr or b"")[:300].decode("utf-8", "replace")
        # Audio with no embedded APIC art → ffmpeg says "Stream map '' matches
        # no streams" or "does not contain any stream". Expected, not an error.
        _no_art = (
            "does not contain any stream" in stderr_text
            or "matches no streams" in stderr_text
        )
        level = logging.DEBUG if _no_art else logging.WARNING
        logging.log(level, "ffmpeg thumb grab failed exit=%s url=%s stderr=%s",
                    proc.returncode, source_url, stderr_text)
        return None
    return stdout


async def extract_subtitle_vtt(
    source_url: str, track_index: int, file_size: int = 0
) -> Optional[bytes]:
    """Run ffmpeg to extract the Nth subtitle stream and convert it to WebVTT
    bytes. Returns None on failure.

    Extraction demuxes the whole file, so the asyncio deadline must scale with
    file_size — a fixed 180s cap truncated big-file runs (and each retry
    restarted the demux from byte 0, so the track never extracted)."""
    global _ffmpeg_available
    timeout = subtitle_extract_timeout(file_size)
    args = [
        "ffmpeg",
        "-hide_banner", "-loglevel", "error",
        "-i", source_url,
        "-map", f"0:s:{track_index}",
        "-c:s", "webvtt",
        "-f", "webvtt",
        "pipe:1",
    ]
    try:
        proc = await asyncio.create_subprocess_exec(
            *args, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE
        )
    except FileNotFoundError:
        _ffmpeg_available = False
        return None
    try:
        stdout, stderr = await asyncio.wait_for(
            proc.communicate(), timeout=timeout
        )
    except asyncio.TimeoutError:
        await _finish_subprocess(proc)
        logging.warning(
            "ffmpeg subtitle extract timed out after %.0fs (track=%d)",
            timeout, track_index,
        )
        return None
    except asyncio.CancelledError:
        await _finish_subprocess(proc)
        raise
    if proc.returncode != 0:
        logging.warning(
            "ffmpeg subtitle extract failed (track=%d, code=%s): %s",
            track_index, proc.returncode, stderr.decode(errors="replace")[:400],
        )
        return None
    return stdout


def extract_pgs_sup(
    source_url: str, track_index: int, file_size: int = 0
) -> "asyncio.Task[Optional[bytes]]":
    """Demux an embedded PGS track to raw .sup bytes (container-level copy).

    Unlike text tracks, PGS can't convert to WebVTT — browsers render it
    client-side from the raw presentation-graphic segments (same delivery
    shape Jellyfin-web uses with libpgs). The demux is a full sequential
    file read, so the timeout scales with file size like subtitle_extract
    above.
    """
    timeout = subtitle_extract_timeout(file_size)
    args = [
        "ffmpeg",
        "-hide_banner", "-loglevel", "error",
        "-i", source_url,
        "-map", f"0:s:{track_index}",
        "-c", "copy",
        "-f", "sup",
        "pipe:1",
    ]

    async def _run() -> Optional[bytes]:
        global _ffmpeg_available
        try:
            proc = await asyncio.create_subprocess_exec(
                *args, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE
            )
        except FileNotFoundError:
            _ffmpeg_available = False
            return None
        try:
            stdout, stderr = await asyncio.wait_for(proc.communicate(), timeout=timeout)
        except asyncio.TimeoutError:
            await _finish_subprocess(proc)
            logging.warning(
                "ffmpeg PGS demux timed out after %.0fs (track=%d)", timeout, track_index,
            )
            return None
        except asyncio.CancelledError:
            await _finish_subprocess(proc)
            raise
        if proc.returncode != 0 or not stdout:
            logging.warning(
                "ffmpeg PGS demux failed (track=%d, code=%s): %s",
                track_index, proc.returncode, stderr.decode(errors="replace")[:400],
            )
            return None
        return stdout

    return asyncio.ensure_future(_run())


def build_playlist(probe_result: ProbeResult, segment_url_template: str) -> str:
    """Build a VOD HLS manifest. segment_url_template must contain '{n}'.

    fMP4 sessions (probe_result.remux_fmp4) also use this manifest: ffmpeg's
    segment muxer writes each .m4s as a standalone MP4 with its own moov
    (movflags=+empty_moov), so no EXT-X-MAP init segment is required.
    """
    lines = [
        "#EXTM3U",
        "#EXT-X-VERSION:3",
        f"#EXT-X-TARGETDURATION:{SEGMENT_SECONDS}",
        "#EXT-X-MEDIA-SEQUENCE:0",
        "#EXT-X-PLAYLIST-TYPE:VOD",
    ]
    total = probe_result.duration
    for n in range(probe_result.segment_count):
        remaining = total - n * SEGMENT_SECONDS
        seg_dur = min(SEGMENT_SECONDS, remaining) if remaining > 0 else SEGMENT_SECONDS
        lines.append(f"#EXTINF:{seg_dur:.3f},")
        lines.append(segment_url_template.format(n=n))
    lines.append("#EXT-X-ENDLIST")
    lines.append("")
    return "\n".join(lines)
