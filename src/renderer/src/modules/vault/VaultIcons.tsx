import type { ReactElement, SVGProps } from 'react';

export type VaultIconProps = SVGProps<SVGSVGElement> & { size?: number };

function baseProps({
  size = 16,
  strokeWidth = 1.6,
  ...rest
}: VaultIconProps): SVGProps<SVGSVGElement> {
  return {
    width: size,
    height: size,
    viewBox: '0 0 16 16',
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth,
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
    'aria-hidden': true,
    focusable: false,
    ...rest
  };
}

export function PlusIcon(props: VaultIconProps): ReactElement {
  return (
    <svg {...baseProps(props)}>
      <path d="M8 3v10M3 8h10" />
    </svg>
  );
}

export function NewNoteIcon(props: VaultIconProps): ReactElement {
  return (
    <svg {...baseProps(props)}>
      <path d="M4 2.5h5L12.5 6v7.5H4a1 1 0 0 1-1-1v-9a1 1 0 0 1 1-1Z" />
      <path d="M9 2.5V6h3.5" />
      <path d="M6 10h3M7.5 8.5v3" />
    </svg>
  );
}

export function NewFolderIcon(props: VaultIconProps): ReactElement {
  return (
    <svg {...baseProps(props)}>
      <path d="M2 4.5A1.5 1.5 0 0 1 3.5 3h3L8 4.5h4.5A1.5 1.5 0 0 1 14 6v6a1.5 1.5 0 0 1-1.5 1.5h-9A1.5 1.5 0 0 1 2 12V4.5Z" />
      <path d="M8 7.2v3.6M6.2 9h3.6" />
    </svg>
  );
}

export function SidebarCollapseIcon(props: VaultIconProps): ReactElement {
  return (
    <svg {...baseProps(props)}>
      <rect x="2" y="2.5" width="12" height="11" rx="2" />
      <path d="M6 2.5v11" />
      <path d="M12.4 8H9M10.5 6.5 9 8l1.5 1.5" />
    </svg>
  );
}

export function SidebarExpandIcon(props: VaultIconProps): ReactElement {
  return (
    <svg {...baseProps(props)}>
      <rect x="2" y="2.5" width="12" height="11" rx="2" />
      <path d="M6 2.5v11" />
      <path d="M9 8h3.4M11 6.5 12.5 8 11 9.5" />
    </svg>
  );
}

export function ChevronRightIcon(props: VaultIconProps): ReactElement {
  return (
    <svg {...baseProps(props)}>
      <path d="m6 3.5 4.5 4.5L6 12.5" />
    </svg>
  );
}

export function SearchIcon(props: VaultIconProps): ReactElement {
  return (
    <svg {...baseProps(props)}>
      <circle cx="7.2" cy="7.2" r="4.3" />
      <path d="m10.5 10.5 2.8 2.8" />
    </svg>
  );
}

export function FilterIcon(props: VaultIconProps): ReactElement {
  return (
    <svg {...baseProps(props)}>
      <path d="M2.5 3.5h11l-4.2 5v4l-2.6-1.3V8.5l-4.2-5Z" />
    </svg>
  );
}

export function TextSearchIcon(props: VaultIconProps): ReactElement {
  return (
    <svg {...baseProps(props)}>
      <path d="M2.5 4h8M2.5 7h4.8M2.5 10h3.8" />
      <circle cx="10.5" cy="10" r="2.2" />
      <path d="m12.1 11.6 1.4 1.4" />
    </svg>
  );
}

export function FileTextIcon(props: VaultIconProps): ReactElement {
  return (
    <svg {...baseProps(props)}>
      <path d="M4 2.5h5L12.5 6v7.5H4a1 1 0 0 1-1-1v-9a1 1 0 0 1 1-1Z" />
      <path d="M9 2.5V6h3.5M5.5 8.5h5M5.5 11h3.5" />
    </svg>
  );
}

export function FolderIcon(props: VaultIconProps): ReactElement {
  return (
    <svg {...baseProps(props)}>
      <path d="M2 4.5A1.5 1.5 0 0 1 3.5 3h3L8 4.5h4.5A1.5 1.5 0 0 1 14 6v6a1.5 1.5 0 0 1-1.5 1.5h-9A1.5 1.5 0 0 1 2 12V4.5Z" />
    </svg>
  );
}

export function FolderOpenIcon(props: VaultIconProps): ReactElement {
  return (
    <svg {...baseProps(props)}>
      <path d="M2 10V4.5A1.5 1.5 0 0 1 3.5 3h3L8 4.5h4.5A1.5 1.5 0 0 1 14 6v.8" />
      <path d="M2 10.2 3.4 7a1.5 1.5 0 0 1 1.4-.9h9.1a.8.8 0 0 1 .76 1.06l-1.45 4.7a1.5 1.5 0 0 1-1.43 1.05H3.47A1.47 1.47 0 0 1 2 11.44v-1.24Z" />
    </svg>
  );
}

export function EditIcon(props: VaultIconProps): ReactElement {
  return (
    <svg {...baseProps(props)}>
      <path d="M10.8 3.2 12.8 5.2 6.6 11.4l-2.9.7.7-2.9 6.4-6Z" />
      <path d="m9.6 4.4 2 2" />
    </svg>
  );
}

export function ReadingIcon(props: VaultIconProps): ReactElement {
  return (
    <svg {...baseProps(props)}>
      <path d="M2.5 4.2c1.8-.6 3.6-.2 5.5 1 1.9-1.2 3.7-1.6 5.5-1v7.1c-1.8-.6-3.6-.2-5.5 1-1.9-1.2-3.7-1.6-5.5-1V4.2Z" />
      <path d="M8 5.2v7.1" />
    </svg>
  );
}

export function SourceIcon(props: VaultIconProps): ReactElement {
  return (
    <svg {...baseProps(props)}>
      <path d="m6 4.5-3.5 3.5L6 11.5M10 4.5l3.5 3.5L10 11.5" />
    </svg>
  );
}

export function OutlineIcon(props: VaultIconProps): ReactElement {
  return (
    <svg {...baseProps(props)}>
      <path d="M5.5 4h8M5.5 8h8M5.5 12h8" />
      <path d="M2.5 4h.01M2.5 8h.01M2.5 12h.01" />
    </svg>
  );
}

export function ObsidianIcon(props: VaultIconProps): ReactElement {
  return (
    <svg {...baseProps(props)}>
      <path d="M8 1.8 12.8 5.5 11.3 12 8 14.2 4.7 12 3.2 5.5 8 1.8Z" />
      <path d="M3.2 5.5 6.3 7.2 8 14.2M12.8 5.5 9.7 7.2 8 14.2M6.3 7.2h3.4M8 1.8v5.4" />
    </svg>
  );
}

export function FileManagerIcon(props: VaultIconProps): ReactElement {
  return (
    <svg {...baseProps(props)}>
      <path d="M2 5A1.5 1.5 0 0 1 3.5 3.5h2.9l1.4 1.5h4.7A1.5 1.5 0 0 1 14 6.5v5A1.5 1.5 0 0 1 12.5 13h-9A1.5 1.5 0 0 1 2 11.5v-6.5Z" />
      <path d="M5.5 7.5h.01M10.5 7.5h.01M5.6 9.8c1.3 1.2 3.5 1.2 4.8 0" />
    </svg>
  );
}

export function RefreshIcon(props: VaultIconProps): ReactElement {
  return (
    <svg {...baseProps(props)}>
      <path d="M13 8a5 5 0 1 1-1.4-3.5" />
      <path d="M13 3v2.5h-2.5" />
    </svg>
  );
}

export function MoreIcon(props: VaultIconProps): ReactElement {
  return (
    <svg {...baseProps(props)}>
      <circle cx="3.5" cy="8" r="0.8" />
      <circle cx="8" cy="8" r="0.8" />
      <circle cx="12.5" cy="8" r="0.8" />
    </svg>
  );
}

export function TrashIcon(props: VaultIconProps): ReactElement {
  return (
    <svg {...baseProps(props)}>
      <path d="M3 4.5h10M6 4.5V3h4v1.5M4.5 4.5l.6 8.5h5.8l.6-8.5" />
      <path d="M6.5 7v3.7M9.5 7v3.7" />
    </svg>
  );
}

export function LockIcon(props: VaultIconProps): ReactElement {
  return (
    <svg {...baseProps(props)}>
      <rect x="3.5" y="7" width="9" height="6.5" rx="1.5" />
      <path d="M5.5 7V5.3a2.5 2.5 0 0 1 5 0V7M8 9.6v1.4" />
    </svg>
  );
}

export function ArrowLeftIcon(props: VaultIconProps): ReactElement {
  return (
    <svg {...baseProps(props)}>
      <path d="M12.5 8h-9M6.5 4.5 3 8l3.5 3.5" />
    </svg>
  );
}

export function ArrowRightIcon(props: VaultIconProps): ReactElement {
  return (
    <svg {...baseProps(props)}>
      <path d="M3.5 8h9M9.5 4.5 13 8l-3.5 3.5" />
    </svg>
  );
}

export function CloseIcon(props: VaultIconProps): ReactElement {
  return (
    <svg {...baseProps(props)}>
      <path d="m4 4 8 8M12 4l-8 8" />
    </svg>
  );
}

export function FlashcardIcon(props: VaultIconProps): ReactElement {
  return (
    <svg {...baseProps(props)}>
      <rect x="4.5" y="2.5" width="9" height="8.5" rx="1.5" />
      <rect x="2.5" y="5" width="9" height="8.5" rx="1.5" />
      <path d="M5 8.5h4.2M5 11h2.6" />
    </svg>
  );
}

export function PopoutWindowIcon(props: VaultIconProps): ReactElement {
  return (
    <svg {...baseProps(props)}>
      <path d="M8 3.5H4A1.5 1.5 0 0 0 2.5 5v7A1.5 1.5 0 0 0 4 13.5h7a1.5 1.5 0 0 0 1.5-1.5V8" />
      <path d="M9.5 2.5h4v4M13.5 2.5 8 8" />
    </svg>
  );
}

export function WarningIcon(props: VaultIconProps): ReactElement {
  return (
    <svg {...baseProps(props)}>
      <path d="M8 2.5 14 13H2L8 2.5Z" />
      <path d="M8 6.2v3.1M8 11.3h.01" />
    </svg>
  );
}

export function CheckIcon(props: VaultIconProps): ReactElement {
  return (
    <svg {...baseProps(props)}>
      <path d="m3.5 8.2 2.8 2.8 6.2-6.2" />
    </svg>
  );
}

export function ExportMarkdownIcon(props: VaultIconProps): ReactElement {
  return (
    <svg {...baseProps(props)}>
      <path d="M4 2.5h5.2L12.5 5.8v7.7H4a1 1 0 0 1-1-1v-9a1 1 0 0 1 1-1Z" />
      <path d="M9 2.5v3.3h3.5" />
      <path d="M8 7.6v4.2M6.2 10.2 8 12l1.8-1.8" />
    </svg>
  );
}

export function ExportPdfIcon(props: VaultIconProps): ReactElement {
  return (
    <svg {...baseProps(props)}>
      <path d="M4 2.5h5.2L12.5 5.8v7.7H4a1 1 0 0 1-1-1v-9a1 1 0 0 1 1-1Z" />
      <path d="M9 2.5v3.3h3.5" />
      <path d="M5.5 9.2h5M5.5 11.4h3.2" />
    </svg>
  );
}
