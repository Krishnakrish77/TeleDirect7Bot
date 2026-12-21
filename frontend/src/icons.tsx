import type { SVGProps } from 'react';

type Props = SVGProps<SVGSVGElement>;

function IconBase(props: Props) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      {...props}
    />
  );
}

export function SearchIcon(props: Props) {
  return (
    <IconBase {...props}>
      <path d="m21 21-4.34-4.34" />
      <circle cx="11" cy="11" r="7" />
    </IconBase>
  );
}

export function PlayIcon(props: Props) {
  return (
    <IconBase {...props}>
      <path d="M8 5v14l11-7Z" />
    </IconBase>
  );
}

export function PauseIcon(props: Props) {
  return (
    <IconBase {...props}>
      <path d="M8 5v14" />
      <path d="M16 5v14" />
    </IconBase>
  );
}

export function SkipBackIcon(props: Props) {
  return (
    <IconBase {...props}>
      <path d="m19 20-10-8 10-8v16Z" />
      <path d="M5 19V5" />
    </IconBase>
  );
}

export function SkipForwardIcon(props: Props) {
  return (
    <IconBase {...props}>
      <path d="m5 4 10 8-10 8V4Z" />
      <path d="M19 5v14" />
    </IconBase>
  );
}

export function ShuffleIcon(props: Props) {
  return (
    <IconBase {...props}>
      <path d="M16 3h5v5" />
      <path d="M4 20 21 3" />
      <path d="M21 16v5h-5" />
      <path d="m15 15 6 6" />
      <path d="M4 4h3l4 4" />
    </IconBase>
  );
}

export function SparkleIcon(props: Props) {
  return (
    <IconBase {...props}>
      <path d="M12 4l2 6 6 2-6 2-2 6-2-6-6-2 6-2z" />
    </IconBase>
  );
}

/**
 * CouchMate — the assistant's face. A rounded robot head with the spark of
 * agency: antenna tip glows, visor eyes read as "attentive", and the mouth
 * bar is a play triangle so the mark still says "watch" at a glance.
 * Filled shapes + generous negative space survive tiny FAB sizes.
 */
export function CouchMateIcon(props: Props) {
  return (
    <svg viewBox="0 0 24 24" fill="currentColor" stroke="none" aria-hidden="true" {...props}>
      {/* antenna: the agent is live/reachable */}
      <rect x="11.2" y="1.6" width="1.6" height="3.4" rx="0.8" opacity="0.9" />
      <circle cx="12" cy="1.9" r="1.5" />
      {/* head: rounded bot shell */}
      <path d="M6.2 5.4h11.6A3.2 3.2 0 0 1 21 8.6v7.2a3.2 3.2 0 0 1-3.2 3.2H6.2A3.2 3.2 0 0 1 3 15.8V8.6a3.2 3.2 0 0 1 3.2-3.2z" />
      {/* visor: recessed face plate */}
      <rect x="5.4" y="7.9" width="13.2" height="8" rx="2.4" opacity="0.22" />
      {/* eyes: evenly spaced, upper half of the visor */}
      <circle cx="9.1" cy="10.7" r="1.35" fill="var(--bg, #0b0c0e)" />
      <circle cx="14.9" cy="10.7" r="1.35" fill="var(--bg, #0b0c0e)" />
      {/* mouth: small play triangle, centred like a chin badge */}
      <path d="M11.05 13.1a.62.62 0 0 1 .95-.53l2.3 1.4a.62.62 0 0 1 0 1.06l-2.3 1.4a.62.62 0 0 1-.95-.53z" fill="var(--bg, #0b0c0e)" opacity="0.92" />
      {/* ear pods */}
      <rect x="0.9" y="10.2" width="2" height="4" rx="1" opacity="0.85" />
      <rect x="21.1" y="10.2" width="2" height="4" rx="1" opacity="0.85" />
    </svg>
  );
}

export function AutoplayIcon(props: Props) {
  // Infinity — the recognizable "keep playing similar music" mark.
  return (
    <IconBase {...props}>
      <path d="M6.5 7.5a4.5 4.5 0 1 0 0 9c2.5 0 4-2.2 5.5-4.5s3-4.5 5.5-4.5a4.5 4.5 0 1 1 0 9c-2.5 0-4-2.2-5.5-4.5S9 7.5 6.5 7.5Z" />
    </IconBase>
  );
}

export function RepeatIcon(props: Props) {
  return (
    <IconBase {...props}>
      <path d="m17 2 4 4-4 4" />
      <path d="M3 11V9a4 4 0 0 1 4-4h14" />
      <path d="m7 22-4-4 4-4" />
      <path d="M21 13v2a4 4 0 0 1-4 4H3" />
    </IconBase>
  );
}

export function BookmarkIcon(props: Props) {
  return (
    <IconBase {...props}>
      <path d="M6 4h12a1 1 0 0 1 1 1v16l-7-4-7 4V5a1 1 0 0 1 1-1Z" />
    </IconBase>
  );
}

export function CheckIcon(props: Props) {
  return (
    <IconBase {...props}>
      <path d="M20 6 9 17l-5-5" />
    </IconBase>
  );
}

export function ThumbUpIcon(props: Props) {
  return (
    <IconBase {...props}>
      <path d="M7 10v11" />
      <path d="M15 6.5 14 10h5.2a2 2 0 0 1 1.94 2.5l-1.4 5.5A4 4 0 0 1 15.86 21H4a2 2 0 0 1-2-2v-7a2 2 0 0 1 2-2h2.3a2 2 0 0 0 1.7-1l3.2-5.3a2.2 2.2 0 0 1 4.1 1.4Z" />
    </IconBase>
  );
}

export function ThumbDownIcon(props: Props) {
  return (
    <IconBase {...props}>
      <path d="M17 14V3" />
      <path d="M9 17.5 10 14H4.8a2 2 0 0 1-1.94-2.5l1.4-5.5A4 4 0 0 1 8.14 3H20a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2h-2.3a2 2 0 0 0-1.7 1l-3.2 5.3a2.2 2.2 0 0 1-4.1-1.4Z" />
    </IconBase>
  );
}

export function ChevronRightIcon(props: Props) {
  return (
    <IconBase {...props}>
      <path d="m9 18 6-6-6-6" />
    </IconBase>
  );
}

export function ChevronDownIcon(props: Props) {
  return (
    <IconBase {...props}>
      <path d="m6 9 6 6 6-6" />
    </IconBase>
  );
}

export function ChevronUpIcon(props: Props) {
  return (
    <IconBase {...props}>
      <path d="m6 15 6-6 6 6" />
    </IconBase>
  );
}

export function FilterIcon(props: Props) {
  return (
    <IconBase {...props}>
      <path d="M4 6h16" />
      <path d="M7 12h10" />
      <path d="M10 18h4" />
    </IconBase>
  );
}

export function ChartIcon(props: Props) {
  return (
    <IconBase {...props}>
      <path d="M4 19V5" />
      <path d="M4 19h16" />
      <path d="M8 16v-5" />
      <path d="M13 16V8" />
      <path d="M18 16v-3" />
    </IconBase>
  );
}

export function SettingsIcon(props: Props) {
  return (
    <IconBase {...props}>
      <circle cx="12" cy="12" r="3" />
      <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33h.01a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51h.01a1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82v.01a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
    </IconBase>
  );
}

export function ShieldIcon(props: Props) {
  return (
    <IconBase {...props}>
      <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10Z" />
      <path d="M9 12l2 2 4-4" />
    </IconBase>
  );
}

export function EyeOffIcon(props: Props) {
  return (
    <IconBase {...props}>
      <path d="M9.88 9.88a3 3 0 1 0 4.24 4.24" />
      <path d="M10.73 5.08A10.43 10.43 0 0 1 12 5c7 0 10 7 10 7a13.16 13.16 0 0 1-1.67 2.68" />
      <path d="M6.61 6.61A13.526 13.526 0 0 0 2 12s3 7 10 7a9.74 9.74 0 0 0 5.39-1.61" />
      <line x1="2" x2="22" y1="2" y2="22" />
    </IconBase>
  );
}

export function LogOutIcon(props: Props) {
  return (
    <IconBase {...props}>
      <path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4" />
      <path d="M16 17l5-5-5-5" />
      <path d="M21 12H9" />
    </IconBase>
  );
}

export function UserIcon(props: Props) {
  return (
    <IconBase {...props}>
      <path d="M19 21a7 7 0 0 0-14 0" />
      <circle cx="12" cy="8" r="4" />
    </IconBase>
  );
}

export function MusicIcon(props: Props) {
  return (
    <IconBase {...props}>
      <path d="M9 18V5l12-2v13" />
      <circle cx="6" cy="18" r="3" />
      <circle cx="18" cy="16" r="3" />
    </IconBase>
  );
}

export function BookOpenIcon(props: Props) {
  return (
    <IconBase {...props}>
      <path d="M2 3h6a4 4 0 0 1 4 4v14a3 3 0 0 0-3-3H2V3Z" />
      <path d="M22 3h-6a4 4 0 0 0-4 4v14a3 3 0 0 1 3-3h7V3Z" />
    </IconBase>
  );
}

export function FilmIcon(props: Props) {
  return (
    <IconBase {...props}>
      <rect x="3" y="5" width="18" height="14" rx="2" />
      <path d="M8 5v14" />
      <path d="M16 5v14" />
      <path d="M3 10h5" />
      <path d="M16 10h5" />
      <path d="M3 14h5" />
      <path d="M16 14h5" />
    </IconBase>
  );
}

export function PhotosIcon(props: Props) {
  // A small stack of photos rather than a single frame: this section is a
  // library, and one frame read as another media icon next to Movies/TV.
  return (
    <IconBase {...props}>
      <path d="M8 17H4a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2v1" />
      <rect x="8" y="8" width="14" height="13" rx="2" />
      <circle cx="12.4" cy="12.4" r="1.4" />
      <path d="m21.5 18.6-2.6-2.6-3.9 4.2" />
    </IconBase>
  );
}

export function TvIcon(props: Props) {
  return (
    <IconBase {...props}>
      <rect x="2" y="4" width="20" height="14" rx="2" />
      <path d="M8 20h8" />
      <path d="M12 18v2" />
    </IconBase>
  );
}

export function BroadcastIcon(props: Props) {
  return (
    <IconBase {...props}>
      <path d="M12 18v4" />
      <path d="M8 22h8" />
      <circle cx="12" cy="12" r="2" />
      <path d="M16.24 7.76a6 6 0 0 1 0 8.48" />
      <path d="M7.76 16.24a6 6 0 0 1 0-8.48" />
      <path d="M19.07 4.93a10 10 0 0 1 0 14.14" />
      <path d="M4.93 19.07a10 10 0 0 1 0-14.14" />
    </IconBase>
  );
}

export function HomeIcon(props: Props) {
  return (
    <IconBase {...props}>
      <path d="m3 11 9-8 9 8" />
      <path d="M5 10v10h14V10" />
      <path d="M9 20v-6h6v6" />
    </IconBase>
  );
}

export function ListIcon(props: Props) {
  return (
    <IconBase {...props}>
      <path d="M8 6h13" />
      <path d="M8 12h13" />
      <path d="M8 18h13" />
      <path d="M3 6h.01" />
      <path d="M3 12h.01" />
      <path d="M3 18h.01" />
    </IconBase>
  );
}

export function ListPlusIcon(props: Props) {
  return (
    <IconBase {...props}>
      <path d="M11 6h10" />
      <path d="M11 12h10" />
      <path d="M11 18h10" />
      <path d="M3 12h6" />
      <path d="M6 9v6" />
    </IconBase>
  );
}

export function VolumeIcon(props: Props) {
  return (
    <IconBase {...props}>
      <path d="M11 5 6 9H3v6h3l5 4V5Z" />
      <path d="M15.5 8.5a5 5 0 0 1 0 7" />
      <path d="M18.5 5.5a9 9 0 0 1 0 13" />
    </IconBase>
  );
}

export function CaptionsIcon(props: Props) {
  return (
    <IconBase {...props}>
      <rect x="3" y="5" width="18" height="14" rx="2" />
      <path d="M7 12h2" />
      <path d="M11 12h6" />
      <path d="M7 15h5" />
      <path d="M14 15h3" />
    </IconBase>
  );
}

export function MaximizeIcon(props: Props) {
  return (
    <IconBase {...props}>
      <path d="M8 3H5a2 2 0 0 0-2 2v3" />
      <path d="M16 3h3a2 2 0 0 1 2 2v3" />
      <path d="M8 21H5a2 2 0 0 1-2-2v-3" />
      <path d="M16 21h3a2 2 0 0 0 2-2v-3" />
    </IconBase>
  );
}

export function PictureInPictureIcon(props: Props) {
  return (
    <IconBase {...props}>
      <rect x="3" y="5" width="18" height="14" rx="2" />
      <rect x="12" y="12" width="6" height="4" rx="1" />
    </IconBase>
  );
}

export function DownloadIcon(props: Props) {
  return (
    <IconBase {...props}>
      <path d="M12 3v12" />
      <path d="m7 10 5 5 5-5" />
      <path d="M5 21h14" />
    </IconBase>
  );
}

export function ShareIcon(props: Props) {
  return (
    <IconBase {...props}>
      <path d="M4 12v8a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-8" />
      <path d="m16 6-4-4-4 4" />
      <path d="M12 2v13" />
    </IconBase>
  );
}

export function MoreVerticalIcon(props: Props) {
  return (
    <IconBase {...props} fill="currentColor" stroke="none">
      <circle cx="12" cy="5" r="1.6" />
      <circle cx="12" cy="12" r="1.6" />
      <circle cx="12" cy="19" r="1.6" />
    </IconBase>
  );
}

export function XIcon(props: Props) {
  return (
    <IconBase {...props}>
      <path d="M18 6 6 18" />
      <path d="m6 6 12 12" />
    </IconBase>
  );
}

export function TrashIcon(props: Props) {
  return (
    <IconBase {...props}>
      <path d="M3 6h18" />
      <path d="M8 6V4h8v2" />
      <path d="M6 6l1 15h10l1-15" />
      <path d="M10 11v6" />
      <path d="M14 11v6" />
    </IconBase>
  );
}

export function StarIcon(props: Props & { filled?: boolean }) {
  const { filled, ...rest } = props;
  return (
    <IconBase {...rest} fill={filled ? 'currentColor' : 'none'}>
      <path d="m12 2 3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2z" />
    </IconBase>
  );
}

export function InfoIcon(props: Props) {
  return (
    <IconBase {...props}>
      <circle cx="12" cy="12" r="10" />
      <path d="M12 16v-4" />
      <path d="M12 8h.01" />
    </IconBase>
  );
}

export function ArrowLeftIcon(props: Props) {
  return (
    <IconBase {...props}>
      <path d="m12 19-7-7 7-7" />
      <path d="M19 12H5" />
    </IconBase>
  );
}

export function ChevronLeftIcon(props: Props) {
  return (
    <IconBase {...props}>
      <path d="m15 18-6-6 6-6" />
    </IconBase>
  );
}

export function PlusIcon(props: Props) {
  return (
    <IconBase {...props}>
      <path d="M5 12h14" />
      <path d="M12 5v14" />
    </IconBase>
  );
}

export function AlbumIcon(props: Props) {
  // Stacked rectangles with a folded corner — reads as a collection, not a
  // single photo (that's PhotosIcon) nor a file folder.
  return (
    <IconBase {...props}>
      <rect x="3" y="3" width="18" height="18" rx="2" />
      <path d="M3 9h18" />
      <path d="M9 21V9" />
    </IconBase>
  );
}

export function RestoreIcon(props: Props) {
  return (
    <IconBase {...props}>
      <path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8" />
      <path d="M3 3v5h5" />
    </IconBase>
  );
}

export function PencilIcon(props: Props) {
  return (
    <IconBase {...props}>
      <path d="M17 3a2.85 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z" />
      <path d="m15 5 4 4" />
    </IconBase>
  );
}

export function ImageIcon(props: Props) {
  return (
    <IconBase {...props}>
      <rect x="3" y="3" width="18" height="18" rx="2" />
      <circle cx="9" cy="9" r="2" />
      <path d="m21 15-3.086-3.086a2 2 0 0 0-2.828 0L6 21" />
    </IconBase>
  );
}

export function HeartIcon(props: Props & { filled?: boolean }) {
  const { filled, ...rest } = props;
  return (
    <IconBase {...rest} fill={filled ? 'currentColor' : 'none'}>
      <path d="M20.84 4.61a5.5 5.5 0 0 0-7.78 0L12 5.67l-1.06-1.06a5.5 5.5 0 0 0-7.78 7.78l1.06 1.06L12 21.23l7.78-7.78 1.06-1.06a5.5 5.5 0 0 0 0-7.78z" />
    </IconBase>
  );
}

export function MapIcon(props: Props) {
  return (
    <IconBase {...props}>
      <polygon points="3 6 9 3 15 6 21 3 21 18 15 21 9 18 3 21 3 6" />
      <line x1="9" y1="3" x2="9" y2="18" />
      <line x1="15" y1="6" x2="15" y2="21" />
    </IconBase>
  );
}
