FROM node:22-slim AS frontend-builder

WORKDIR /app

COPY frontend/package*.json frontend/
RUN cd frontend && npm ci

COPY frontend frontend
RUN cd frontend \
    && mkdir -p ../main/server/static \
    && npm run build


# ffmpeg + ffprobe for on-demand HLS, ca-certificates for HTTPS to Telegram,
# libchromaprint-tools (fpcalc) for cross-episode intro fingerprinting.
# zlib/libjpeg/webp libs back Pillow's thumbnail generation (TeleDirect Photos).
FROM python:3.12-slim

RUN apt-get update \
    && apt-get install -y --no-install-recommends \
         ffmpeg \
         ca-certificates \
         libchromaprint-tools \
         zlib1g \
         libjpeg62-turbo \
         libwebp7 \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY requirements.txt .
RUN pip install --no-cache-dir --upgrade pip \
    && pip install --no-cache-dir -r requirements.txt

COPY . .

COPY --from=frontend-builder /app/main/server/static/app main/server/static/app

# MALLOC_ARENA_MAX=2: the run_in_executor thread pools otherwise let glibc
# grow one heap arena per thread, pinning tens of MB that never return to
# the OS. Cache-size caps below trade a smaller resident set for slightly
# more frequent refetches (durable copies still live in Mongo):
#   SUB_L1_CACHE_MAX_BYTES  subtitle bytes kept in RAM (default 64 MB)
#   TMDB_IMAGE_CACHE_MAX_BYTES  poster/backdrop bytes kept in RAM (default 64 MB)
#   IPTV_LOGO_CACHE_MAX_BYTES   channel-logo bytes kept in RAM (default 32 MB)
#   THUMB_CACHE_MAX             thumbnail entries kept in RAM (default 256)
ENV PYTHONUNBUFFERED=1 \
    PORT=8080 \
    MALLOC_ARENA_MAX=2 \
    SUB_L1_CACHE_MAX_BYTES=16777216 \
    TMDB_IMAGE_CACHE_MAX_BYTES=16777216 \
    IPTV_LOGO_CACHE_MAX_BYTES=8388608 \
    THUMB_CACHE_MAX=128
EXPOSE 8080

CMD ["python", "-m", "main"]
