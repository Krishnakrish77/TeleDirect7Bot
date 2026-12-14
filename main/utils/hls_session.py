"""
Long-lived ffmpeg-per-stream HLS sessions.

Replaces the per-segment ffmpeg pattern. One ffmpeg subprocess per file
produces all segments sequentially to /tmp via ``-f segment``, and route
handlers just send the .ts files from disk. The big wins:

  * No per-segment startup cost — sequential playback is smooth.
  * Output timestamps stay on the playlist's continuous timeline, avoiding
    PTS gaps/overlaps and frame-replay stutter at segment boundaries.
  * Backward seek within already-produced segments is free (file is on
    disk). Forward-seek beyond the current production cursor restarts
    ffmpeg from the seek point.

Constraints we accept:
  * Disk pressure: one session ≈ one source-file's worth of bytes on
    /tmp. Idle sessions are reaped after IDLE_TTL. Concurrent sessions
    are capped via MAX_SESSIONS (LRU eviction).
"""

from __future__ import annotations

import asyncio
import logging
import math
import os
import shutil
import time
from pathlib import Path
from typing import Dict, Optional, Tuple

from main.utils import hls as hls_module


SEGMENT_SECONDS = hls_module.SEGMENT_SECONDS
WORK_ROOT = Path(os.environ.get("HLS_SESSION_ROOT", "/tmp/hls"))
IDLE_TTL = int(os.environ.get("HLS_SESSION_IDLE_TTL", str(30 * 60)))
# Sessions are keyed on (message_id, audio_index). Each session writes the
# full source file to /tmp as ffmpeg runs (one session ≈ one file's disk).
# Keep default low (2) on free-tier hosts where /tmp is ~1 GB. For servers
# with more headroom or multi-audio files (N tracks = N slots per viewer),
# raise with HLS_SESSION_MAX env var.
MAX_SESSIONS = int(os.environ.get("HLS_SESSION_MAX", "2"))
# Re-encoding is CPU-bound, unlike the normal remux path. Limit it separately
# so a couple of HEVC/AV1 viewers cannot starve the bot or ordinary HLS users.
MAX_TRANSCODE_SESSIONS = int(os.environ.get("HLS_TRANSCODE_MAX", "1"))
# Do not let a request wait for the duration of another viewer's full-file
# transcode.  A busy encoder is a retryable capacity condition, not a 504.
TRANSCODE_ACQUIRE_TIMEOUT = float(os.environ.get("HLS_TRANSCODE_ACQUIRE_TIMEOUT", "5"))
# Admission is based on the immutable source size. It is deliberately
# conservative: a session can write approximately a full rendition to disk.
# Zero means use the currently available disk space after the free-space floor.
SESSION_DISK_BUDGET = int(os.environ.get("HLS_SESSION_DISK_BUDGET", "0"))
MIN_FREE_DISK_BYTES = int(os.environ.get("HLS_SESSION_MIN_FREE_BYTES", str(128 * 1024 * 1024)))
# If a requested segment is more than this many segments ahead of what
# ffmpeg has produced, restart ffmpeg from the requested segment instead
# of waiting (which would otherwise mean polling forever).
RESTART_AHEAD_THRESHOLD = int(os.environ.get("HLS_SESSION_AHEAD_THRESH", "20"))
SEGMENT_WAIT_TIMEOUT = float(os.environ.get("HLS_SESSION_WAIT_TIMEOUT", "30.0"))


class HlsSessionCapacityError(RuntimeError):
    """Raised when a new HLS session cannot be admitted safely."""


class HlsSession:
    """One long-lived ffmpeg instance producing HLS segments for a single
    source file / audio track combination to disk."""

    def __init__(self, message_id: int, source_url: str,
                 duration: float, audio_codec: Optional[str],
                 audio_index: int = 0, *, transcode_video: bool = False,
                 fmp4: bool = False, source_size: int = 0):
        self.message_id = message_id
        self.source_url = source_url
        self.duration = duration
        self.audio_codec = audio_codec
        self.audio_index = audio_index
        # transcode_video=True → libx264/AAC re-encode into .ts segments.
        # transcode_video=False with fmp4=True → -c copy into fragmented-MP4
        # segments (browser-decodable codec, no encode cost).
        self.transcode_video = transcode_video
        self.fmp4 = fmp4
        self.source_size = max(0, int(source_size or 0))
        # A token belongs to one ffmpeg process.  The old stderr task can
        # finish after a seek starts a replacement; identity checking keeps it
        # from releasing the replacement process's semaphore slot.
        self._transcode_slot_token: object | None = None
        self.work_dir = WORK_ROOT / str(message_id) / f"a{audio_index}"
        # A fresh session must not inherit partial segments from a crashed
        # previous process. Completed segments are an optimization, not state.
        shutil.rmtree(self.work_dir, ignore_errors=True)
        self.work_dir.mkdir(parents=True, exist_ok=True)
        self.proc: Optional[asyncio.subprocess.Process] = None
        self.proc_lock = asyncio.Lock()
        self.last_request = time.monotonic()
        self.segment_count = max(1, math.ceil(max(0.0, duration) / SEGMENT_SECONDS))
        # Segment number ffmpeg is currently producing FROM. Used to detect
        # backward-seek (need restart from the earlier point).
        self.start_segment = 0
        # Captured stderr from the most recent ffmpeg run, useful for logs.
        self._stderr_task: Optional[asyncio.Task] = None

    # -- file helpers --------------------------------------------------

    def segment_ext(self) -> str:
        return ".m4s" if self.fmp4 else ".ts"

    def segment_path(self, n: int) -> Path:
        return self.work_dir / f"{n:05d}{self.segment_ext()}"

    def latest_produced(self) -> int:
        """Highest segment number currently on disk (-1 if none)."""
        try:
            files = list(self.work_dir.glob(f"*{self.segment_ext()}"))
        except OSError:
            return -1
        latest = -1
        for f in files:
            try:
                n = int(f.stem)
                if n > latest:
                    latest = n
            except ValueError:
                continue
        return latest

    def _discard_from(self, from_segment: int) -> None:
        """Remove stale segments at/after a restart point.

        ffmpeg writes segment files in-place. If a restart begins at segment N,
        any old N+1 file would otherwise make N look complete before the new
        writer has finished flushing it.
        """
        try:
            files = list(self.work_dir.glob(f"*{self.segment_ext()}"))
        except OSError:
            return
        for f in files:
            try:
                if int(f.stem) >= from_segment:
                    f.unlink(missing_ok=True)
            except (OSError, ValueError):
                continue

    def _segment_ready(self, segment_n: int) -> bool:
        """True only when segment_n is complete enough to serve."""
        path = self.segment_path(segment_n)
        try:
            if not path.exists() or path.stat().st_size <= 0:
                return False
        except OSError:
            return False

        next_path = self.segment_path(segment_n + 1)
        try:
            if next_path.exists() and next_path.stat().st_size > 0:
                return True
        except OSError:
            pass

        # Last segment has no N+1 marker. Treat it as complete only after
        # ffmpeg exits successfully, or when it is an existing on-disk segment
        # from a completed run and no process is currently attached.
        if segment_n >= self.segment_count - 1:
            if self.proc is None:
                return True
            return self.proc.returncode == 0
        return False

    # -- ffmpeg control ------------------------------------------------

    def _ffmpeg_args(self, from_segment: int) -> list[str]:
        start_sec = from_segment * SEGMENT_SECONDS
        if self.audio_codec in hls_module.BROWSER_AUDIO_OK:
            audio_args = ["-c:a", "copy"]
        else:
            audio_args = ["-c:a", "aac", "-b:a", "160k", "-ac", "2"]
        if self.transcode_video:
            video_args = [
                "-c:v", "libx264", "-preset", "veryfast", "-crf", "21",
                "-pix_fmt", "yuv420p",
                # Make every six-second HLS boundary independently decodable.
                "-force_key_frames", f"expr:gte(t,n_forced*{SEGMENT_SECONDS})",
                "-sc_threshold", "0",
            ]
        else:
            video_args = ["-c:v", "copy"]

        # fMP4 copy path: fragmented-MP4 segments that hls.js consumes via
        # MSE. frag_keyframe forces a fragment boundary at each keyframe so
        # segment cutting stays clean; empty_moov + default_base_moof make
        # each segment a valid standalone movie fragment.
        if self.fmp4:
            return [
                "ffmpeg",
                "-y",
                "-hide_banner",
                "-loglevel", "error",
                "-fflags", "+genpts+discardcorrupt",
                "-ss", f"{start_sec:.3f}",
                "-i", self.source_url,
                *(["-map", "0:v:0?", "-map", f"0:a:{self.audio_index}"]
                  if self.audio_codec
                  else ["-map", "0:v:0?", "-map", f"0:a:{self.audio_index}?"]),
                *video_args,
                *audio_args,
                "-f", "segment",
                "-segment_time", str(SEGMENT_SECONDS),
                "-segment_format", "mp4",
                "-segment_format_options",
                "movflags=+frag_keyframe+empty_moov+default_base_moof",
                "-segment_start_number", str(from_segment),
                "-output_ts_offset", f"{start_sec:.3f}",
                "-avoid_negative_ts", "disabled",
                str(self.work_dir / "%05d.m4s"),
            ]
        return [
            "ffmpeg",
            "-y",
            "-hide_banner",
            "-loglevel", "error",
            # Regenerate PTS from DTS on the input so B-frame-heavy
            # sources don't surface non-monotonic timestamps to the
            # browser's MSE pipeline (which raises
            # CHUNK_DEMUXER_ERROR_APPEND_FAILED and stalls playback).
            # +discardcorrupt drops frames with broken timestamps rather
            # than emitting them and breaking the segment.
            "-fflags", "+genpts+discardcorrupt",
            "-ss", f"{start_sec:.3f}",
            "-i", self.source_url,
            # Known-audio files map the stream REQUIRED — with '?', a transient
            # cold-read failure (loopback contention on a mid-file seek)
            # silently drops the audio and every later segment plays muted,
            # worse than failing the session so the next request restarts it.
            # Video-only files (audio_codec None) keep both maps optional.
            *(["-map", "0:v:0?", "-map", f"0:a:{self.audio_index}"]
              if self.audio_codec
              else ["-map", "0:v:0?", "-map", f"0:a:{self.audio_index}?"]),
            *video_args,
            *audio_args,
            "-f", "segment",
            "-segment_time", str(SEGMENT_SECONDS),
            "-segment_format", "mpegts",
            "-segment_start_number", str(from_segment),
            # Keep every segment on the playlist's one continuous timeline.
            # Resetting each .ts to zero makes Chrome's MSE append path reject
            # later fragments with CHUNK_DEMUXER_ERROR_APPEND_FAILED (DTS not
            # in sequence), especially when playback enters HLS after a seek
            # or direct-stream fallback. A restarted producer starts at
            # `from_segment`, so offset its generated timestamps to that
            # segment's advertised EXTINF position as well.
            "-output_ts_offset", f"{start_sec:.3f}",
            "-avoid_negative_ts", "disabled",
            str(self.work_dir / "%05d.ts"),
        ]

    async def _drain_stderr(self, proc: asyncio.subprocess.Process,
                            slot_token: object | None = None) -> None:
        try:
            if proc.stderr is not None:
                while True:
                    line = await proc.stderr.readline()
                    if not line:
                        break
                    logging.debug("ffmpeg(msg=%d): %s", self.message_id,
                                  line.decode(errors="replace").rstrip())
        except Exception:
            pass
        finally:
            # A completed full-file session no longer consumes CPU. Release
            # its scarce encode slot even if it stays cached for seeking.
            await proc.wait()
            self._release_transcode_slot(slot_token)

    def _release_transcode_slot(self, slot_token: object | None = None) -> None:
        if (
            self._transcode_slot_token is not None
            and (slot_token is None or self._transcode_slot_token is slot_token)
        ):
            _transcode_sem().release()
            self._transcode_slot_token = None

    async def _kill_proc_unlocked(self) -> None:
        if self.proc and self.proc.returncode is None:
            try:
                self.proc.terminate()
                try:
                    await asyncio.wait_for(self.proc.wait(), timeout=5)
                except asyncio.TimeoutError:
                    self.proc.kill()
                    try:
                        await asyncio.wait_for(self.proc.wait(), timeout=3)
                    except asyncio.TimeoutError:
                        logging.warning(
                            "hls_session msg=%d: ffmpeg did not exit after SIGKILL",
                            self.message_id,
                        )
            except ProcessLookupError:
                pass
        if self._stderr_task and not self._stderr_task.done():
            self._stderr_task.cancel()
        self.proc = None
        self._stderr_task = None
        self._release_transcode_slot()

    async def _start_unlocked(self, from_segment: int) -> None:
        await self._kill_proc_unlocked()
        self._discard_from(from_segment)
        args = self._ffmpeg_args(from_segment)
        slot_token = None
        if self.transcode_video:
            try:
                await asyncio.wait_for(
                    _transcode_sem().acquire(), timeout=TRANSCODE_ACQUIRE_TIMEOUT
                )
            except asyncio.TimeoutError as exc:
                raise HlsSessionCapacityError("HLS transcoder is busy") from exc
            slot_token = object()
            self._transcode_slot_token = slot_token
        try:
            self.proc = await asyncio.create_subprocess_exec(
                *args,
                stdout=asyncio.subprocess.DEVNULL,
                stderr=asyncio.subprocess.PIPE,
            )
        except FileNotFoundError:
            logging.error("ffmpeg not installed; HLS sessions disabled")
            self.proc = None
            self._release_transcode_slot(slot_token)
            return
        except BaseException:
            # EMFILE/EAGAIN/PermissionError etc. — without releasing, the
            # (default 1) transcode slot is lost forever and every future
            # session 503s "transcoder is busy" until restart.
            self._release_transcode_slot(slot_token)
            raise
        self.start_segment = from_segment
        self._stderr_task = asyncio.create_task(self._drain_stderr(self.proc, slot_token))
        logging.info(
            "hls_session msg=%d started %sffmpeg from segment %d",
            self.message_id, "transcoding " if self.transcode_video else "",
            from_segment,
        )

    # -- public API ----------------------------------------------------

    async def request(self, segment_n: int,
                      timeout: float = SEGMENT_WAIT_TIMEOUT) -> Optional[Path]:
        """Return the on-disk path of segment_n, waiting for ffmpeg to
        produce it if needed. Restarts ffmpeg if the segment is too far
        ahead of the current production cursor."""
        self.last_request = time.monotonic()
        path = self.segment_path(segment_n)
        if self._segment_ready(segment_n):
            return path

        async with self.proc_lock:
            # Re-check after acquiring the lock.
            if self._segment_ready(segment_n):
                return path

            need_restart = False
            if self.proc is None or self.proc.returncode is not None:
                need_restart = True
            else:
                latest = self.latest_produced()
                if segment_n > latest + RESTART_AHEAD_THRESHOLD:
                    need_restart = True
                elif segment_n < self.start_segment:
                    # User seeked backward to a segment we never produced
                    # in this ffmpeg run.
                    need_restart = True

            if need_restart:
                await self._start_unlocked(segment_n)

        # Poll for the file outside the lock so concurrent requests for
        # different segments don't serialize behind this one.
        loop = asyncio.get_running_loop()
        deadline = loop.time() + timeout
        while loop.time() < deadline:
            if self._segment_ready(segment_n):
                return path
            await asyncio.sleep(0.25)
        return None

    async def stop(self) -> None:
        async with self.proc_lock:
            await self._kill_proc_unlocked()

    def cleanup_disk(self) -> None:
        shutil.rmtree(self.work_dir, ignore_errors=True)
        # Remove the parent message-id dir if it's now empty (i.e. all
        # audio-track sub-dirs have been cleaned up). rmdir is a no-op when
        # sibling aN dirs still exist, so this is always safe to attempt.
        try:
            self.work_dir.parent.rmdir()
        except OSError:
            pass


# --- Registry of active sessions -------------------------------------

# Key is (message_id, audio_index) so each audio track gets its own session.
_sessions: Dict[Tuple[int, int], HlsSession] = {}
_sessions_lock = asyncio.Lock()
_reaper_task: Optional[asyncio.Task] = None
_transcode_semaphore: Optional[asyncio.Semaphore] = None


def _transcode_sem() -> asyncio.Semaphore:
    global _transcode_semaphore
    if _transcode_semaphore is None:
        _transcode_semaphore = asyncio.Semaphore(MAX_TRANSCODE_SESSIONS)
    return _transcode_semaphore


async def get_or_start(message_id: int, source_url: str,
                       duration: float, audio_codec: Optional[str],
                       audio_index: int = 0, *, transcode_video: bool = False,
                       fmp4: bool = False, source_size: int = 0) -> HlsSession:
    key = (message_id, audio_index)
    async with _sessions_lock:
        session = _sessions.get(key)
        if session is not None:
            return session

        source_size = max(0, int(source_size or 0))
        try:
            free_bytes = shutil.disk_usage(WORK_ROOT.parent).free
        except OSError:
            raise HlsSessionCapacityError("HLS work disk is unavailable")
        if free_bytes < MIN_FREE_DISK_BYTES:
            raise HlsSessionCapacityError("HLS work disk is nearly full")
        if source_size:
            reserved = sum(session.source_size for session in _sessions.values())
            disk_budget = free_bytes - MIN_FREE_DISK_BYTES
            if SESSION_DISK_BUDGET:
                disk_budget = min(disk_budget, SESSION_DISK_BUDGET)
            if reserved + source_size > disk_budget:
                raise HlsSessionCapacityError("HLS disk budget is exhausted")

        # LRU evict if over capacity.
        if len(_sessions) >= MAX_SESSIONS:
            victim_key = min(_sessions, key=lambda k: _sessions[k].last_request)
            victim = _sessions.pop(victim_key)
            asyncio.create_task(_retire(victim))
            logging.info("hls_session evicted msg=%d audio=%d (capacity)",
                         victim_key[0], victim_key[1])

        session = HlsSession(message_id, source_url, duration, audio_codec,
                             audio_index=audio_index, transcode_video=transcode_video,
                             fmp4=fmp4, source_size=source_size)
        _sessions[key] = session
        return session


async def _retire(session: HlsSession) -> None:
    await session.stop()
    session.cleanup_disk()


async def _reaper() -> None:
    while True:
        try:
            await asyncio.sleep(300)
            now = time.monotonic()
            to_evict = []
            async with _sessions_lock:
                for key, sess in list(_sessions.items()):
                    if now - sess.last_request > IDLE_TTL:
                        to_evict.append(key)
                for key in to_evict:
                    sess = _sessions.pop(key, None)
                    if sess is not None:
                        asyncio.create_task(_retire(sess))
                        logging.info("hls_session evicted msg=%d audio=%d (idle)",
                                     key[0], key[1])
        except asyncio.CancelledError:
            raise
        except Exception:
            logging.exception("hls_session reaper error")


def ensure_reaper_running() -> None:
    """Idempotent — call once at startup."""
    global _reaper_task
    if _reaper_task is None or _reaper_task.done():
        _reaper_task = asyncio.create_task(_reaper())


def cleanup_orphaned_workdirs() -> None:
    """Remove HLS output left by a previous process before accepting traffic."""
    try:
        if not WORK_ROOT.exists():
            return
        for child in WORK_ROOT.iterdir():
            if child.is_dir():
                shutil.rmtree(child, ignore_errors=True)
            elif child.is_file():
                child.unlink(missing_ok=True)
    except OSError:
        logging.warning("could not clean stale HLS work directory %s", WORK_ROOT, exc_info=True)


async def shutdown_all() -> None:
    async with _sessions_lock:
        sessions = list(_sessions.values())
        _sessions.clear()
    await asyncio.gather(*(_retire(s) for s in sessions), return_exceptions=True)
