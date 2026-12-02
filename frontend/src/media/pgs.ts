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
  // libpgs constructs a CLASSIC Worker, but Vite's ?url asset is served as an
  // ES module in the deployed bundle — handed straight to new Worker() it
  // throws "Unexpected token 'export'" and the renderer never starts. Fetch
  // the ?url target's bytes and serve them from a blob: URL instead; a blob
  // worker is always classic, so the IIFE bundle runs as libpgs expects.
  // (Production emits the real worker chunk as the ?url default — no
  // indirection to unwrap, despite what the dev-time shim suggests.)
  try {
    // Dynamic import is required here (style-rule exception): Vite's ?url
    // suffix is only honored on `import()` calls — a static import would
    // inline the worker module itself instead of resolving to its asset URL.
    const workerAssetUrl = (await import('libpgs/dist/libpgs.worker.js?url')).default;
    const source = await fetch(workerAssetUrl, { cache: 'force-cache' }).then((r) => r.text());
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
