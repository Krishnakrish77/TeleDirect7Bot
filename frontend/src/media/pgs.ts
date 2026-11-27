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

function loadLibpgs(): Promise<{ Ctor: PgsConstructor; workerUrl: string } | null> {
  if (!libpgsPromise) {
    // ?url keeps the worker asset resolvable in dev (served from node_modules)
    // and emits a content-hashed chunk in the production build.
    libpgsPromise = Promise.all([
      import('libpgs'),
      import('libpgs/dist/libpgs.worker.js?url'),
    ])
      .then(([module, workerModule]) => ({
        Ctor: module.PgsRenderer,
        workerUrl: workerModule.default,
      }))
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
    subUrl: track.url,
    workerUrl: libpgs.workerUrl,
    aspectRatio: 'contain',
  });
}

export function isPgsTrack(track: SubtitleTrack | undefined | null): boolean {
  return track?.kind === 'pgs' && Boolean(track.url);
}
