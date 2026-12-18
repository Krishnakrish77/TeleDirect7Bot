"""
Read-side helpers for the media hub.

Browse / search / tag all delegate to the in-process media_index — bots
can't call Telegram's getHistory or search methods, so the catalogue is
maintained ourselves (see main/utils/media_index.py).
"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import List, Optional, Tuple


PAGE_SIZE = 24


@dataclass
class ExternalSubtitle:
    """A sidecar .srt/.vtt uploaded to BIN_CHANNEL alongside a video."""
    bin_message_id: int
    secure_hash: str  # for validating /sub/.../ext-{id}.vtt requests
    language: str = ""
    label: str = ""


# slots=True: the in-memory catalogue holds one HubItem per BIN message plus
# derived bucket copies. Without slots each instance carries a ~50-field
# __dict__ (~2 KB); with slots the same fields collapse to ~400 B and
# attribute access gets faster. All call sites only read/write declared
# fields (the bulk-merge setattr loop in media_index enumerates declared
# names), so this is behavior-neutral.
@dataclass(slots=True)
class HubItem:
    message_id: int
    secure_hash: str
    title: str
    year: Optional[int]
    description: str
    tags: List[str]
    duration: int
    file_size: int
    has_thumb: bool
    quality: str = ""  # parsed resolution bucket: 480p / 720p / 1080p / 4K / ""
    # Theatre-print release tag: "PreDVD" / "DVDScr" / "HDTS" / "TS" / "TC" /
    # "CAM" or "" for a clean source. Parsed from the filename/caption at
    # index time, overridable via the admin bulk action.
    source_type: str = ""
    file_name: str = ""  # original media filename, retained for sidecar matching
    subtitles: List[ExternalSubtitle] = field(default_factory=list)
    # Text or image subtitle streams discovered by the codec probe. The
    # timestamp distinguishes a verified zero from an older, unprobed item.
    embedded_subtitle_count: int = 0
    subtitles_probed_at: float = 0.0
    series_key: str = ""           # slug; "" for movies/standalone uploads
    series_title: str = ""         # human-friendly series name
    season: Optional[int] = None
    episode: Optional[int] = None
    episode_end: Optional[int] = None  # set for multi-ep files (e.g. S01E01-E03)
    intro_start: Optional[float] = None  # seconds — start of opening credits / intro
    intro_end:   Optional[float] = None  # seconds — end of intro (skip-to target)
    intro_source: str = ""         # "" (none) | "auto" (detector) | "manual" (admin — never overwritten)
    recap_start: Optional[float] = None  # seconds — start of recap segment
    recap_end:   Optional[float] = None  # seconds — end of recap segment
    chapters: List[dict] = field(default_factory=list)  # [{start: seconds, title: str}]
    # Slug shared by every upload of the same film (different filenames /
    # release groups). "" for series episodes and uniquely-titled uploads.
    movie_key: str = ""
    # --- TMDB enrichment (optional; populated by the enrich pipeline) ---
    tmdb_id: Optional[int] = None
    tmdb_kind: str = ""            # "movie" or "tv", "" if unenriched
    imdb_id: str = ""
    tmdb_vote_average: float = 0.0
    tmdb_vote_count: int = 0
    tmdb_vote_checked_at: float = 0.0
    poster_path: str = ""          # TMDB relative path; prepend image base
    backdrop_path: str = ""
    overview: str = ""
    tmdb_genres: List[str] = field(default_factory=list)
    cast: List[str] = field(default_factory=list)   # top billed actors (TMDB)
    director: str = ""                              # director(s), comma-separated
    tmdb_runtime_minutes: int = 0
    tmdb_certification: str = ""
    tmdb_keywords: List[str] = field(default_factory=list)
    tmdb_logo_path: str = ""
    tmdb_details_checked_at: float = 0.0
    enriched_at: float = 0.0       # unix ts; 0 means never attempted
    # --- ffprobe-derived codec info (optional; populated by codec_probe) -----
    # ``video_codec`` is e.g. "h264" / "hevc" / "av1"; ``pix_fmt`` is the
    # pixel format (e.g. "yuv420p" for 8-bit, "yuv420p10le" for 10-bit).
    # ``probed_at`` is the unix ts of the last probe attempt; 0 means
    # never probed.
    video_codec: str = ""
    pix_fmt: str = ""
    probed_at: float = 0.0
    # Audio codec inside a VIDEO file (first audio stream), e.g. "eac3".
    # Video-only field — ``audio_codec`` above is for music uploads.
    # Drives the direct-vs-HLS source choice: Edge/Chromium can't decode
    # AC3/E-AC3/DTS, so such sources must start in the HLS rendition
    # (which transcodes to AAC) instead of playing silently.
    source_audio_codec: str = ""
    # --- TMDB per-episode metadata (only meaningful for TV) -----------------
    # Populated by enrich_one / enrich_with_tmdb_id when both season and
    # episode are known and a successful /tv/{id}/season/{S} payload was
    # available. Empty strings when not fetched yet.
    episode_title: str = ""
    episode_overview: str = ""
    episode_still_path: str = ""
    episode_air_date: str = ""
    episode_tmdb_vote_average: float = 0.0
    episode_tmdb_vote_count: int = 0
    episode_tmdb_vote_checked_at: float = 0.0
    trailer_key: str = ""          # YouTube video ID; "" if not available
    # --- Music metadata (populated for audio files) ---
    media_kind: str = ""           # "video" | "audio" | ""
    artist: str = ""               # performer / artist name
    album_title: str = ""          # album name (from ffprobe tags or admin)
    album_key: str = ""            # URL slug: slugify(artist-album) or slugify(artist)
    track_number: Optional[int] = None  # position in album
    # Audio-stream quality details — populated by codec_probe for audio files
    audio_codec: str = ""          # "flac", "mp3", "aac", "opus", etc.
    audio_sample_rate: int = 0     # Hz: 44100, 48000, 96000, …
    audio_bit_depth: int = 0       # 16, 24, 32; 0 for lossy formats
    # --- Book metadata (admin-selected Google Books records) --------------
    # Kept apart from TMDB so document uploads never enter the video
    # enrichment pipeline.  ``book_source_key`` is the canonical Open
    # Library work key (for example ``/works/OL123W``).
    book_authors: List[str] = field(default_factory=list)
    book_isbn: str = ""
    book_publisher: str = ""
    book_language: str = ""
    book_page_count: int = 0
    book_cover_url: str = ""
    book_source_key: str = ""
    book_subjects: List[str] = field(default_factory=list)
    # Public-library organization, curated in the admin editor. A collection
    # is intentionally independent from Google Books metadata (for example a
    # personal reading list or a multi-volume series).
    book_collection: str = ""
    book_collection_order: Optional[int] = None
    # Fields that TMDB enrichment must not overwrite because the admin set
    # them manually.  Values: "title", "year", "series_title".
    admin_locked: List[str] = field(default_factory=list)
    hidden: bool = False               # hidden from library (still streamable via direct URL)
    # Monotonic unix timestamp of the last catalogue mutation of this row
    # (index, admin edit, enrichment write-back). Bumped on every
    # ``_store_upsert``; replicas and the leader use it as a version vector
    # so catalogue *edits* — not just new uploads — propagate across roles.
    updated_at: float = 0.0


@dataclass
class SeriesGroup:
    """A virtual hub entry collapsing all episodes of one series."""
    series_key: str
    series_title: str
    episode_count: int
    season_count: int
    latest_message_id: int  # for newest-first ordering of the hub page
    poster_item: "HubItem"  # representative episode used for thumb/year/tags
    art_item: Optional["HubItem"] = None
    has_thumb: bool = False
    new_episode_item: Optional["HubItem"] = None


@dataclass
class MovieGroup:
    """A virtual hub entry collapsing multiple uploads of the same movie."""
    movie_key: str
    title: str
    year: Optional[int]
    variant_count: int
    latest_message_id: int   # for newest-first ordering of the hub page
    poster_item: "HubItem"
    art_item: Optional["HubItem"] = None
    has_thumb: bool = False
    total_size: int = 0      # sum of variant file sizes — used for "largest" sort
    quality: str = ""        # best badge across variants: source tag or resolution


@dataclass
class AlbumGroup:
    """A virtual hub entry collapsing all tracks of one album."""
    album_key: str
    album_title: str        # human-friendly album name
    artist: str             # performer / artist
    track_count: int
    latest_message_id: int  # for newest-first ordering
    poster_item: "HubItem"  # representative track for thumbnail/year
    has_thumb: bool = False
    max_file_size: int = 0  # largest track size — for "largest" sort key


# Imports kept at the bottom to avoid a circular import with media_index,
# which itself imports HubItem from this module.
from main.utils import media_index  # noqa: E402


async def query(
    *,
    q: str = "",
    year: Optional[int] = None,
    quality: str = "",
    tag: str = "",
    sort: str = "newest",
    before_id: Optional[int] = None,
    limit: int = PAGE_SIZE,
) -> Tuple[List[HubItem], Optional[int]]:
    return media_index.query(
        q=q, year=year, quality=quality, tag=tag, sort=sort,
        before_id=before_id, limit=limit,
    )

