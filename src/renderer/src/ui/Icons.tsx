import type { ReactElement, SVGProps } from 'react';

type IconProps = SVGProps<SVGSVGElement> & { size?: number };

function baseProps({ size = 15, ...rest }: IconProps): SVGProps<SVGSVGElement> {
  return {
    width: size,
    height: size,
    viewBox: '0 0 16 16',
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 1.6,
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
    'aria-hidden': true,
    focusable: false,
    ...rest
  };
}

export function SearchIcon(props: IconProps): ReactElement {
  return (
    <svg {...baseProps(props)}>
      <circle cx="7.25" cy="7.25" r="4.5" />
      <path d="m10.75 10.75 2.75 2.75" />
    </svg>
  );
}

export function CrosshairIcon(props: IconProps): ReactElement {
  return (
    <svg {...baseProps(props)}>
      <path d="M2.5 5.5V3.5a1 1 0 0 1 1-1h2" />
      <path d="M10.5 2.5h2a1 1 0 0 1 1 1v2" />
      <path d="M13.5 10.5v2a1 1 0 0 1-1 1h-2" />
      <path d="M5.5 13.5h-2a1 1 0 0 1-1-1v-2" />
      <path d="M8 5v6" />
      <path d="M5 8h6" />
    </svg>
  );
}

export function WaveIcon(props: IconProps): ReactElement {
  return (
    <svg {...baseProps(props)}>
      <path d="M2 8h1" />
      <path d="M4.5 5.5v5" />
      <path d="M7 3.5v9" />
      <path d="M9.5 5v6" />
      <path d="M12 6.5v3" />
      <path d="M14 8h0.5" />
    </svg>
  );
}

/** Recording variant of the waveform icon: same dimensions, softer in-place pulse. */
export function AudioRecActiveIcon(props: IconProps): ReactElement {
  return (
    <svg {...baseProps(props)}>
      <circle cx="8" cy="8" r="2.1" fill="currentColor" stroke="none" />
      <path d="M4.5 5v6" />
      <path d="M2.8 6.5v3" />
      <path d="M11.5 4.8v6.4" />
      <path d="M13.2 6.5v3" />
    </svg>
  );
}

export function PlayIcon(props: IconProps): ReactElement {
  return (
    <svg {...baseProps(props)}>
      <path d="M5.5 3.5v9l7-4.5-7-4.5Z" fill="currentColor" stroke="none" />
    </svg>
  );
}

export function PauseIcon(props: IconProps): ReactElement {
  return (
    <svg {...baseProps(props)}>
      <rect x="4" y="3.5" width="2.8" height="9" rx="0.8" fill="currentColor" stroke="none" />
      <rect x="9.2" y="3.5" width="2.8" height="9" rx="0.8" fill="currentColor" stroke="none" />
    </svg>
  );
}

export function LinkIcon(props: IconProps): ReactElement {
  return (
    <svg {...baseProps(props)}>
      <path d="M6.5 9.5 9.5 6.5" />
      <path d="M7.8 4.6 9 3.4a2.3 2.3 0 0 1 3.3 3.3l-1.2 1.2" />
      <path d="M8.2 11.4 7 12.6a2.3 2.3 0 0 1-3.3-3.3l1.2-1.2" />
    </svg>
  );
}

export function AgentIcon(props: IconProps): ReactElement {
  return (
    <svg {...baseProps(props)}>
      <rect x="3" y="4" width="10" height="7" rx="1.5" />
      <path d="M5.5 14v-3M10.5 14v-3M2 7.5h1M13 7.5h1" />
      <circle cx="6" cy="8" r="0.9" fill="currentColor" stroke="none" />
      <circle cx="10" cy="8" r="0.9" fill="currentColor" stroke="none" />
    </svg>
  );
}

export function ArrowLeftIcon(props: IconProps): ReactElement {
  return (
    <svg {...baseProps(props)}>
      <path d="M13 8H3" />
      <path d="M7 4 3 8l4 4" />
    </svg>
  );
}

export function ArrowRightIcon(props: IconProps): ReactElement {
  return (
    <svg {...baseProps(props)}>
      <path d="M3 8h10" />
      <path d="M9 4l4 4-4 4" />
    </svg>
  );
}

export function RefreshIcon(props: IconProps): ReactElement {
  return (
    <svg {...baseProps(props)}>
      <path d="M13 8a5 5 0 1 1-1.4-3.5" />
      <path d="M13 3v2.5h-2.5" />
    </svg>
  );
}

export function SplitPaneIcon(props: IconProps): ReactElement {
  return (
    <svg {...baseProps(props)}>
      <rect x="2" y="3" width="12" height="10" rx="1.5" />
      <path d="M8.5 3v10" />
    </svg>
  );
}

export function MonitorPlayIcon(props: IconProps): ReactElement {
  return (
    <svg {...baseProps(props)}>
      <rect x="2" y="3" width="12" height="8.5" rx="1.5" />
      <path d="M6 13.5h4" />
      <path d="M7 5.5v3.5l3-1.75L7 5.5Z" fill="currentColor" stroke="none" />
    </svg>
  );
}

export function NotesIcon(props: IconProps): ReactElement {
  return (
    <svg {...baseProps(props)}>
      <rect x="3" y="2.5" width="10" height="11" rx="1.5" />
      <path d="M5.5 6h5M5.5 8.5h5M5.5 11h3" />
    </svg>
  );
}

export function DistillQueueIcon(props: IconProps): ReactElement {
  return (
    <svg {...baseProps(props)}>
      <path d="M6.1 2.5h3.8" />
      <path d="M6.6 2.5v3.1L3.45 11.65a1.25 1.25 0 0 0 1.1 1.85h6.9a1.25 1.25 0 0 0 1.1-1.85L9.4 5.6V2.5" />
      <path d="M5.15 9.35h5.7" />
      <path d="M7.25 11.15h1.5" />
    </svg>
  );
}

export function ArchiveIcon(props: IconProps): ReactElement {
  return (
    <svg {...baseProps(props)}>
      <rect x="2.5" y="2.75" width="11" height="3.25" rx="1" />
      <path d="M3.75 6v6.25a1 1 0 0 0 1 1h6.5a1 1 0 0 0 1-1V6" />
      <path d="M6.5 9h3" />
    </svg>
  );
}

export function SelectBoxIcon(props: IconProps): ReactElement {
  return (
    <svg {...baseProps(props)}>
      <rect x="2.5" y="2.5" width="11" height="11" rx="2.6" />
      <path d="m5.15 8.15 1.9 1.9 3.8-4.1" />
    </svg>
  );
}

export function BookVaultIcon(props: IconProps): ReactElement {
  return (
    <svg {...baseProps(props)}>
      <path d="M3 3.5A1.5 1.5 0 0 1 4.5 2H13v11.5H4.5A1.5 1.5 0 0 1 3 12V3.5Z" />
      <path d="M3 11.5h10M6 5h4.5" />
    </svg>
  );
}

export function ExternalNoteIcon(props: IconProps): ReactElement {
  return (
    <svg {...baseProps(props)}>
      <path d="M5.5 2.5H3.5A1.5 1.5 0 0 0 2 4v8a1.5 1.5 0 0 0 1.5 1.5h8A1.5 1.5 0 0 0 13 12v-2" />
      <path d="M9 2.5h4.5V7" />
      <path d="M13.5 2.5 7.5 8.5" />
    </svg>
  );
}

export function ImagePlusIcon(props: IconProps): ReactElement {
  return (
    <svg {...baseProps(props)}>
      <rect x="2" y="3" width="12" height="10" rx="1.6" />
      <path d="m2.8 11.2 3-3 2.3 2.2 1.7-1.7 2.2 2.2" />
      <path d="M11 6.2v2.6M9.7 7.5h2.6" />
    </svg>
  );
}

export function CodeIcon(props: IconProps): ReactElement {
  return (
    <svg {...baseProps(props)}>
      <path d="m5.5 4.5-3 3.5 3 3.5" />
      <path d="m10.5 4.5 3 3.5-3 3.5" />
      <path d="m8.8 3.2-1.6 9.6" />
    </svg>
  );
}

export function DocumentIcon(props: IconProps): ReactElement {
  return (
    <svg {...baseProps(props)}>
      <path d="M4 2.5h5.5L12.5 5.5v8a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1v-10a1 1 0 0 1 1-1Z" />
      <path d="M9.5 2.5V5.5h3M5.5 8.5h5M5.5 11h3.5" />
    </svg>
  );
}

export function CheckListIcon(props: IconProps): ReactElement {
  return (
    <svg {...baseProps(props)}>
      <path d="M3 5l1.3 1.3L6.8 3.8" />
      <path d="M8.5 5h4.5" />
      <path d="M3 10.5l1.3 1.3 2.5-2.5" />
      <path d="M8.5 10.5h4.5" />
    </svg>
  );
}

export function HighlightIcon(props: IconProps): ReactElement {
  return (
    <svg {...baseProps(props)}>
      <path d="M9.5 3 13 6.5 6.8 12.7H3.3V9.2L9.5 3Z" />
      <path d="M3 14h10" />
    </svg>
  );
}

export function QuoteIcon(props: IconProps): ReactElement {
  return (
    <svg {...baseProps(props)}>
      <path d="M3.5 9.5V7a2.5 2.5 0 0 1 2.5-2.5h.5v2H6a.5.5 0 0 0-.5.5v.5H7v2.5H3.5Z" />
      <path d="M9.5 9.5V7A2.5 2.5 0 0 1 12 4.5h.5v2H12a.5.5 0 0 0-.5.5v.5H13v2.5H9.5Z" />
    </svg>
  );
}

export function FilmIcon(props: IconProps): ReactElement {
  return (
    <svg {...baseProps(props)}>
      <rect x="2" y="3" width="12" height="10" rx="1.5" />
      <path d="M5 3v10M11 3v10M2 6.5h3M11 6.5h3M2 9.5h3M11 9.5h3" />
    </svg>
  );
}

export function CameraAutoIcon(props: IconProps): ReactElement {
  return (
    <svg {...baseProps(props)}>
      <path d="M2.5 5.5a1 1 0 0 1 1-1h2l1-1.5h3l1 1.5h2a1 1 0 0 1 1 1v6.5a1 1 0 0 1-1 1h-9a1 1 0 0 1-1-1V5.5Z" />
      <circle cx="8" cy="8.5" r="2.2" />
    </svg>
  );
}

export function TrashIcon(props: IconProps): ReactElement {
  return (
    <svg {...baseProps(props)}>
      <path d="M3 4.5h10M6 4.5V3h4v1.5M4.5 4.5l.6 8.5h5.8l.6-8.5" />
    </svg>
  );
}

export function ExpandIcon(props: IconProps): ReactElement {
  return (
    <svg {...baseProps(props)}>
      <path d="M10 2.5h3.5V6M6 13.5H2.5V10M13.5 2.5 9.5 6.5M2.5 13.5l4-4" />
    </svg>
  );
}

export function PopoutIcon(props: IconProps): ReactElement {
  return (
    <svg {...baseProps(props)}>
      <path d="M9.5 2.5h4v4M13.5 2.5 8 8" />
      <path d="M7 3.5H4a1.5 1.5 0 0 0-1.5 1.5v7A1.5 1.5 0 0 0 4 13.5h7a1.5 1.5 0 0 0 1.5-1.5V9" />
    </svg>
  );
}

export function SidebarToggleIcon(props: IconProps): ReactElement {
  return (
    <svg {...baseProps(props)}>
      <rect x="2" y="2.5" width="12" height="11" rx="1.5" />
      <path d="M6 2.5v11" />
    </svg>
  );
}

export function GlobeCookieIcon(props: IconProps): ReactElement {
  return (
    <svg {...baseProps(props)}>
      <circle cx="8" cy="8" r="5.5" />
      <path d="M2.5 8h11M8 2.5c1.6 1.5 2.3 3.4 2.3 5.5S9.6 12 8 13.5M8 2.5C6.4 4 5.7 5.9 5.7 8S6.4 12 8 13.5" />
    </svg>
  );
}

export function ShieldCheckIcon(props: IconProps): ReactElement {
  return (
    <svg {...baseProps(props)}>
      <path d="M8 2 13 4v4c0 3-2.1 5-5 6-2.9-1-5-3-5-6V4l5-2Z" />
      <path d="M5.8 8.2 7.3 9.7 10.4 6.6" />
    </svg>
  );
}

export function SplitVerticalIcon(props: IconProps): ReactElement {
  return (
    <svg {...baseProps(props)}>
      <rect x="2" y="2.5" width="12" height="11" rx="1.5" />
      <path d="M2 8.5h12" />
    </svg>
  );
}

export function TheaterIcon(props: IconProps): ReactElement {
  return (
    <svg {...baseProps(props)}>
      <rect x="1.8" y="3.5" width="12.4" height="9" rx="1.5" />
      <path d="M4.5 6.5V5.5h1.5M11.5 6.5V5.5H10M4.5 9.5v1h1.5M11.5 9.5v1H10" />
    </svg>
  );
}

export function ZoomInIcon(props: IconProps): ReactElement {
  return (
    <svg {...baseProps(props)}>
      <circle cx="7.2" cy="7.2" r="4.7" />
      <path d="M10.8 10.8 13.8 13.8M5.2 7.2h4M7.2 5.2v4" />
    </svg>
  );
}

export function ZoomOutIcon(props: IconProps): ReactElement {
  return (
    <svg {...baseProps(props)}>
      <circle cx="7.2" cy="7.2" r="4.7" />
      <path d="M10.8 10.8 13.8 13.8M5.2 7.2h4" />
    </svg>
  );
}

export function SlidersIcon(props: IconProps): ReactElement {
  return (
    <svg {...baseProps(props)}>
      <path d="M2.5 4.5h11M2.5 8h11M2.5 11.5h11" />
      <circle cx="5.5" cy="4.5" r="1.2" fill="currentColor" stroke="none" />
      <circle cx="10.5" cy="8" r="1.2" fill="currentColor" stroke="none" />
      <circle cx="6.5" cy="11.5" r="1.2" fill="currentColor" stroke="none" />
    </svg>
  );
}

export function CloseIcon(props: IconProps): ReactElement {
  return (
    <svg {...baseProps(props)}>
      <path d="M4 4l8 8M12 4l-8 8" />
    </svg>
  );
}

export function SettingsIcon(props: IconProps): ReactElement {
  return (
    <svg {...baseProps(props)}>
      <circle cx="8" cy="8" r="2.1" />
      <path d="M6.7 2.4h2.6l.4 1.4a4.4 4.4 0 0 1 1.2.7l1.4-.4 1.3 2.2-1 1a4.4 4.4 0 0 1 0 1.4l1 1-1.3 2.2-1.4-.4a4.4 4.4 0 0 1-1.2.7l-.4 1.4H6.7l-.4-1.4a4.4 4.4 0 0 1-1.2-.7l-1.4.4-1.3-2.2 1-1a4.4 4.4 0 0 1 0-1.4l-1-1 1.3-2.2 1.4.4a4.4 4.4 0 0 1 1.2-.7l.4-1.4Z" />
    </svg>
  );
}

export function VolumeOnIcon(props: IconProps): ReactElement {
  return (
    <svg {...baseProps(props)}>
      <path d="M2.5 6.2H5l3.2-2.7v9L5 9.8H2.5V6.2Z" />
      <path d="M10.8 5.6a3.4 3.4 0 0 1 0 4.8" />
      <path d="M12.6 3.8a5.8 5.8 0 0 1 0 8.4" />
    </svg>
  );
}

export function VolumeMuteIcon(props: IconProps): ReactElement {
  return (
    <svg {...baseProps(props)}>
      <path d="M2.5 6.2H5l3.2-2.7v9L5 9.8H2.5V6.2Z" />
      <path d="M10.5 6l3.5 4M14 6l-3.5 4" />
    </svg>
  );
}

export function ClockIcon(props: IconProps): ReactElement {
  return (
    <svg {...baseProps(props)}>
      <circle cx="8" cy="8" r="5.5" />
      <path d="M8 5v3.2l2.1 1.4" />
    </svg>
  );
}

export function EyeIcon(props: IconProps): ReactElement {
  return (
    <svg {...baseProps(props)}>
      <path d="M1.8 8s2.3-4 6.2-4 6.2 4 6.2 4-2.3 4-6.2 4-6.2-4-6.2-4Z" />
      <circle cx="8" cy="8" r="1.8" />
    </svg>
  );
}

export function EditPenIcon(props: IconProps): ReactElement {
  return (
    <svg {...baseProps(props)}>
      <path d="M10.8 2.8 13.2 5.2 5.8 12.6H3.4v-2.4l7.4-7.4Z" />
    </svg>
  );
}

export function DatabaseIcon(props: IconProps): ReactElement {
  return (
    <svg {...baseProps(props)}>
      <ellipse cx="8" cy="4" rx="5" ry="2" />
      <path d="M3 4v8c0 1.1 2.2 2 5 2s5-.9 5-2V4" />
      <path d="M3 8c0 1.1 2.2 2 5 2s5-.9 5-2" />
    </svg>
  );
}

export function SparklesIcon(props: IconProps): ReactElement {
  return (
    <svg {...baseProps(props)}>
      <path d="M8 2.2 9.4 6.6 13.8 8 9.4 9.4 8 13.8 6.6 9.4 2.2 8 6.6 6.6 8 2.2Z" />
    </svg>
  );
}

export function FrameIcon({ size = 44 }: { size?: number }): ReactElement {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 44 44"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.6}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      <path d="M6 14V9a3 3 0 0 1 3-3h5" />
      <path d="M30 6h5a3 3 0 0 1 3 3v5" />
      <path d="M38 30v5a3 3 0 0 1-3 3h-5" />
      <path d="M14 38H9a3 3 0 0 1-3-3v-5" />
      <path d="M22 15v14" />
      <path d="M15 22h14" />
      <circle cx="22" cy="22" r="1.5" fill="currentColor" stroke="none" />
    </svg>
  );
}

export function MoreIcon(props: IconProps): ReactElement {
  return (
    <svg {...baseProps(props)}>
      <circle cx="3.5" cy="8" r="1" fill="currentColor" stroke="none" />
      <circle cx="8" cy="8" r="1" fill="currentColor" stroke="none" />
      <circle cx="12.5" cy="8" r="1" fill="currentColor" stroke="none" />
    </svg>
  );
}

export function OpenExternalIcon(props: IconProps): ReactElement {
  return (
    <svg {...baseProps(props)}>
      <path d="M9 2.5h4.5V7" />
      <path d="M13.5 2.5 7.5 8.5" />
      <path d="M11.5 9.5v3a1 1 0 0 1-1 1h-7a1 1 0 0 1-1-1v-7a1 1 0 0 1 1-1h3" />
    </svg>
  );
}

export function CheckIcon(props: IconProps): ReactElement {
  return (
    <svg {...baseProps(props)}>
      <path d="m3 8.5 3.2 3.2L13 4.8" />
    </svg>
  );
}

export function FolderOpenIcon(props: IconProps): ReactElement {
  return (
    <svg {...baseProps(props)}>
      <path d="M2 4.5A1.5 1.5 0 0 1 3.5 3h3L8 4.5h4.5A1.5 1.5 0 0 1 14 6v1.5" />
      <path d="M2 6.5h11.4a1 1 0 0 1 .96 1.28l-1.2 4.5a1.5 1.5 0 0 1-1.45 1.12H3.2a1.2 1.2 0 0 1-1.2-1.2V6.5Z" />
    </svg>
  );
}

export function WarningIcon(props: IconProps): ReactElement {
  return (
    <svg {...baseProps(props)}>
      <path d="M8 2.4 13.8 12.6a.7.7 0 0 1-.6 1H2.8a.7.7 0 0 1-.6-1L8 2.4Z" />
      <path d="M8 6.2v3.2" />
      <circle cx="8" cy="11.4" r="0.7" fill="currentColor" stroke="none" />
    </svg>
  );
}

/** Thin-line viewfinder + video frame icon for one-click direct frame capture. */
export function CaptureFrameIcon(props: IconProps): ReactElement {
  return (
    <svg {...baseProps(props)}>
      <path d="M2.5 5.2V3.5a1 1 0 0 1 1-1h1.7" />
      <path d="M10.8 2.5h1.7a1 1 0 0 1 1 1v1.7" />
      <path d="M13.5 10.8v1.7a1 1 0 0 1-1 1h-1.7" />
      <path d="M5.2 13.5H3.5a1 1 0 0 1-1-1v-1.7" />
      <rect x="4.5" y="5.1" width="7" height="5.8" rx="1" />
      <path d="M7.2 6.8v2.4L9.4 8 7.2 6.8Z" fill="currentColor" stroke="none" />
    </svg>
  );
}
