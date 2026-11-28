import type { SubtitleTrack } from '../types';

type PgsRendererOptions = {
  video?: HTMLVideoElement;
  canvas?: HTMLCanvasElement;
  timeOffset?: number;
  aspectRatio?: 'contain' | 'cover' | 'fill';
  subUrl?: string;
  workerUrl?: string;
};

type PgsRendererInstance = {
  ready: Promise<void>;
  loadFromUrl: (url: string) => Promise<void>;
  dispose: () => void;
};

type PgsConstructor = new (options: PgsRendererOptions) => PgsRendererInstance;

let libpgsPromise: Promise<{ Ctor: PgsConstructor; workerUrl: string } | null> | null = null;

async function resolveWorkerUrl(): Promise<string | null> {
  // Vite's ?url import emits an ES-module shim ("export {url as default}"),
  // but libpgs constructs a CLASSIC Worker — handing it the shim URL throws
  // "SyntaxError: Unexpected token 'export'" inside importScripts and the
  // renderer never starts. Fetch the shim, take the real chunk URL it
  // re-exports, fetch that script's bytes, and build a blob: URL — a blob
  // worker is always classic, so the IIFE bundle runs as libpgs expects.
  try {
    // Dynamic import is load-bearing here (not laziness): the shim's ?url
    // default only resolves to a content-hashed asset URL through Vite's
    // import-analysis pipeline; a static import would inline the 1-line
    // shim module itself instead of its URL string.
    const shimUrl = (await import('libpgs/dist/libpgs.worker.js?url')).default;
    const shim = await fetch(shimUrl, { cache: 'force-cache' }).then((r) => r.text());
    const match = shim.match(/"([^"]+\.js)"/);
    const realUrl = match?.[1];
    if (!realUrl) throw new Error(`unexpected worker shim: ${shim.slice(0, 80)}`);
    const source = await fetch(realUrl, { cache: 'force-cache' }).then((r) => r.text());
    return URL.createObjectURL(new Blob([source], { type: 'text/javascript' }));
  } catch (err) {
    console.error('libpgs worker failed to load', err);
    return null;
  }
}

function loadLibpgs(): Promise<{ Ctor: PgsConstructor; workerUrl: string } | null> {
  if (!libpgsPromise) {
    // Dynamic import keeps the ~66 KB worker-adjacent bundle out of the
    // main chunk: libpgs is only needed when a viewer actually selects an
    // image-based track.
    libpgsPromise = Promise.all([
      import('libpgs'),
      resolveWorkerUrl(),
    ])
      .then(([module, workerUrl]) =>
        workerUrl ? { Ctor: module.PgsRenderer, workerUrl } : null)
      .catch((err) => {
        console.error('libpgs failed to load', err);
        return null;
      });
  }
  return libpgsPromise;
}

/**
 * Attach a client-side PGS (image-based subtitle) renderer over the video.

 * The server demuxes the embedded track to raw .sup bytes (no transcode);
 * this parses and draws the presentation graphics onto a canvas layered
 * above the <video>, synced off the element's own timeupdate events — so
 * it works identically for direct and HLS playback. Caller owns the
 * lifecycle: dispose() when the selection changes or the source unmounts.
 */
export async function attachPgs(
  video: HTMLVideoElement,
  track: SubtitleTrack,
): Promise<PgsRendererInstance | null> {
  const libpgs = await loadLibpgs();
  if (!libpgs) return null;
  return new libpgs.Ctor({
    video,
    // The worker fetches this URL itself, and our worker runs from a blob:
    // origin — a relative URL would fail to parse there. Resolve against the
    // page origin before handing it over.
    subUrl: new URL(track.url, window.location.href).href,
    workerUrl: libpgs.workerUrl,
    aspectRatio: 'contain',
  });
}

export function isPgsTrack(track: SubtitleTrack | undefined | null): boolean {
  return track?.kind === 'pgs' && Boolean(track.url);
}
