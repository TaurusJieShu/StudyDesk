import type { ReactElement, SVGProps } from 'react';

export type PracticeV3IconProps = Omit<SVGProps<SVGSVGElement>, 'children'> & {
  size?: number;
};

function iconBase({
  size = 16,
  strokeWidth = 1.6,
  ...rest
}: PracticeV3IconProps): SVGProps<SVGSVGElement> {
  return {
    width: size,
    height: size,
    viewBox: '0 0 24 24',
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

export function PracticeV3ArenaIcon(props: PracticeV3IconProps): ReactElement {
  return (
    <svg {...iconBase(props)}>
      <path d="M13.5 3.5 5 13.2h6l-.5 7.3 8.5-9.7h-6l.5-7.3Z" />
    </svg>
  );
}

export function PracticeV3FlowIcon(props: PracticeV3IconProps): ReactElement {
  return (
    <svg {...iconBase(props)}>
      <path d="M4.5 7.5h15M4.5 12h10M4.5 16.5h6.5" />
      <path d="m17.5 14 .02.01M20 17.5l.02.01" />
    </svg>
  );
}

export function PracticeV3BoardIcon(props: PracticeV3IconProps): ReactElement {
  return (
    <svg {...iconBase(props)}>
      <rect x="3.5" y="4.5" width="17" height="15" rx="2" />
      <path d="M9.2 4.5v15M14.8 4.5v15" />
    </svg>
  );
}

export function PracticeV3BankIcon(props: PracticeV3IconProps): ReactElement {
  return (
    <svg {...iconBase(props)}>
      <path d="M4.5 5.5A1.5 1.5 0 0 1 6 4h8.5v15H6a1.5 1.5 0 0 1-1.5-1.5v-12Z" />
      <path d="M14.5 6.5H18a1.5 1.5 0 0 1 1.5 1.5v10.5A1.5 1.5 0 0 1 18 20h-3.5" />
      <path d="M7.5 8.5h5M7.5 12h5M7.5 15.5h3" />
    </svg>
  );
}

export function PracticeV3SwitchIcon(props: PracticeV3IconProps): ReactElement {
  return (
    <svg {...iconBase(props)}>
      <path d="M5 8.5h14M15.5 4.5 19.5 8.5l-4 4" />
      <path d="M19 15.5H5M8.5 11.5l-4 4 4 4" />
    </svg>
  );
}

export function PracticeV3PlayIcon(props: PracticeV3IconProps): ReactElement {
  return (
    <svg {...iconBase(props)}>
      <path d="M8.5 5.5v13l10-6.5-10-6.5Z" />
    </svg>
  );
}

export function PracticeV3ClockIcon(props: PracticeV3IconProps): ReactElement {
  return (
    <svg {...iconBase(props)}>
      <circle cx="12" cy="12" r="8.5" />
      <path d="M12 7.5V12l3 2" />
    </svg>
  );
}

export function PracticeV3CheckIcon(props: PracticeV3IconProps): ReactElement {
  return (
    <svg {...iconBase(props)}>
      <path d="m5 12.5 4.5 4.5L19 7" />
    </svg>
  );
}

export function PracticeV3CheckCircleIcon(props: PracticeV3IconProps): ReactElement {
  return (
    <svg {...iconBase(props)}>
      <circle cx="12" cy="12" r="8.5" />
      <path d="m8 12.3 2.6 2.7 5.4-5.8" />
    </svg>
  );
}

export function PracticeV3CloseIcon(props: PracticeV3IconProps): ReactElement {
  return (
    <svg {...iconBase(props)}>
      <path d="m6 6 12 12M18 6 6 18" />
    </svg>
  );
}

export function PracticeV3ChevronLeftIcon(props: PracticeV3IconProps): ReactElement {
  return (
    <svg {...iconBase(props)}>
      <path d="m14.5 6-6 6 6 6" />
    </svg>
  );
}

export function PracticeV3ChevronRightIcon(props: PracticeV3IconProps): ReactElement {
  return (
    <svg {...iconBase(props)}>
      <path d="m9.5 6 6 6-6 6" />
    </svg>
  );
}

export function PracticeV3ChevronDownIcon(props: PracticeV3IconProps): ReactElement {
  return (
    <svg {...iconBase(props)}>
      <path d="m6 9.5 6 6 6-6" />
    </svg>
  );
}

export function PracticeV3ChevronUpIcon(props: PracticeV3IconProps): ReactElement {
  return (
    <svg {...iconBase(props)}>
      <path d="m6 14.5 6-6 6 6" />
    </svg>
  );
}

export function PracticeV3ArrowLeftIcon(props: PracticeV3IconProps): ReactElement {
  return (
    <svg {...iconBase(props)}>
      <path d="M19 12H5" />
      <path d="m11 6-6 6 6 6" />
    </svg>
  );
}

export function PracticeV3ArrowRightIcon(props: PracticeV3IconProps): ReactElement {
  return (
    <svg {...iconBase(props)}>
      <path d="M5 12h14" />
      <path d="m13 6 6 6-6 6" />
    </svg>
  );
}

export function PracticeV3PlusIcon(props: PracticeV3IconProps): ReactElement {
  return (
    <svg {...iconBase(props)}>
      <path d="M12 5v14M5 12h14" />
    </svg>
  );
}

export function PracticeV3MinusIcon(props: PracticeV3IconProps): ReactElement {
  return (
    <svg {...iconBase(props)}>
      <path d="M5 12h14" />
    </svg>
  );
}

export function PracticeV3EditIcon(props: PracticeV3IconProps): ReactElement {
  return (
    <svg {...iconBase(props)}>
      <path d="M4.5 19.5h4l10-10a2.1 2.1 0 0 0-3-3l-10 10v3Z" />
      <path d="m13.8 8.2 2.9 2.9" />
    </svg>
  );
}

export function PracticeV3ArchiveIcon(props: PracticeV3IconProps): ReactElement {
  return (
    <svg {...iconBase(props)}>
      <path d="M4.5 5h15v4h-15V5Z" />
      <path d="M6 9v10h12V9" />
      <path d="M9.5 13h5" />
    </svg>
  );
}

export function PracticeV3RestoreIcon(props: PracticeV3IconProps): ReactElement {
  return (
    <svg {...iconBase(props)}>
      <path d="M4.5 12a7.5 7.5 0 1 0 2.2-5.3" />
      <path d="M4.5 4.5V9H9" />
    </svg>
  );
}

export function PracticeV3TagIcon(props: PracticeV3IconProps): ReactElement {
  return (
    <svg {...iconBase(props)}>
      <path d="M4.5 5.5v5.6l8.4 8.4 6.1-6.1-8.4-8.4H5a.5.5 0 0 0-.5.5Z" />
      <path d="M8.2 8.2h.01" />
    </svg>
  );
}

export function PracticeV3NoteIcon(props: PracticeV3IconProps): ReactElement {
  return (
    <svg {...iconBase(props)}>
      <path d="M5 4.5h14v15H5a1 1 0 0 1-1-1v-13a1 1 0 0 1 1-1Z" />
      <path d="M8 9h8M8 12.5h8M8 16h5" />
    </svg>
  );
}

export function PracticeV3ImageIcon(props: PracticeV3IconProps): ReactElement {
  return (
    <svg {...iconBase(props)}>
      <rect x="3.5" y="4.5" width="17" height="15" rx="2" />
      <circle cx="8.5" cy="9.5" r="1.4" />
      <path d="m4.5 17 4.8-4.6 3.2 3 2.6-2.4 4.4 4" />
    </svg>
  );
}

export function PracticeV3CopyIcon(props: PracticeV3IconProps): ReactElement {
  return (
    <svg {...iconBase(props)}>
      <rect x="8.5" y="8.5" width="11" height="11" rx="2" />
      <path d="M15.5 8.5V6a1.5 1.5 0 0 0-1.5-1.5H6A1.5 1.5 0 0 0 4.5 6v8A1.5 1.5 0 0 0 6 15.5h2.5" />
    </svg>
  );
}

export function PracticeV3PinIcon(props: PracticeV3IconProps): ReactElement {
  return (
    <svg {...iconBase(props)}>
      <path d="M9 4.5h6l-.8 5.2 3.3 3.3H6.5l3.3-3.3L9 4.5Z" />
      <path d="M12 13v6.5" />
    </svg>
  );
}

export function PracticeV3RefreshIcon(props: PracticeV3IconProps): ReactElement {
  return (
    <svg {...iconBase(props)}>
      <path d="M19 12a7 7 0 1 1-2.1-5" />
      <path d="M19 4.5V9h-4.5" />
    </svg>
  );
}

export function PracticeV3FilterIcon(props: PracticeV3IconProps): ReactElement {
  return (
    <svg {...iconBase(props)}>
      <path d="M4 6h16M7 12h10M10 18h4" />
    </svg>
  );
}

export function PracticeV3TargetIcon(props: PracticeV3IconProps): ReactElement {
  return (
    <svg {...iconBase(props)}>
      <circle cx="12" cy="12" r="8" />
      <circle cx="12" cy="12" r="3" />
      <path d="M12 2v3M12 19v3M2 12h3M19 12h3" />
    </svg>
  );
}

export function PracticeV3AlertIcon(props: PracticeV3IconProps): ReactElement {
  return (
    <svg {...iconBase(props)}>
      <path d="M12 4 21 20H3L12 4Z" />
      <path d="M12 10v4.5M12 17.2h.01" />
    </svg>
  );
}

export function PracticeV3ExpandIcon(props: PracticeV3IconProps): ReactElement {
  return (
    <svg {...iconBase(props)}>
      <path d="M4.5 9.5 12 17l7.5-7.5" />
      <path d="M4.5 4.5h15" />
    </svg>
  );
}

export function PracticeV3CollapseIcon(props: PracticeV3IconProps): ReactElement {
  return (
    <svg {...iconBase(props)}>
      <path d="m4.5 14.5 7.5-7.5 7.5 7.5" />
      <path d="M4.5 19.5h15" />
    </svg>
  );
}

export function PracticeV3GridIcon(props: PracticeV3IconProps): ReactElement {
  return (
    <svg {...iconBase(props)}>
      <rect x="4" y="4" width="6.5" height="6.5" rx="1.4" />
      <rect x="13.5" y="4" width="6.5" height="6.5" rx="1.4" />
      <rect x="4" y="13.5" width="6.5" height="6.5" rx="1.4" />
      <rect x="13.5" y="13.5" width="6.5" height="6.5" rx="1.4" />
    </svg>
  );
}

export function PracticeV3SearchIcon(props: PracticeV3IconProps): ReactElement {
  return (
    <svg {...iconBase(props)}>
      <circle cx="10.8" cy="10.8" r="6.3" />
      <path d="m15.5 15.5 4 4" />
    </svg>
  );
}

export function PracticeV3SkipIcon(props: PracticeV3IconProps): ReactElement {
  return (
    <svg {...iconBase(props)}>
      <path d="m5 6 8 6-8 6V6Z" />
      <path d="M19 5.5v13" />
    </svg>
  );
}

export function PracticeV3ExcludeIcon(props: PracticeV3IconProps): ReactElement {
  return (
    <svg {...iconBase(props)}>
      <circle cx="12" cy="12" r="8.5" />
      <path d="m6.5 6.5 11 11" />
    </svg>
  );
}

export function PracticeV3ListIcon(props: PracticeV3IconProps): ReactElement {
  return (
    <svg {...iconBase(props)}>
      <path d="M8.5 6.5H20M8.5 12H20M8.5 17.5H20" />
      <path d="M4 6.5h.01M4 12h.01M4 17.5h.01" />
    </svg>
  );
}

export function PracticeV3QueueIcon(props: PracticeV3IconProps): ReactElement {
  return (
    <svg {...iconBase(props)}>
      <rect x="3.5" y="4.5" width="17" height="15" rx="2" />
      <path d="M9 4.5v15" />
      <path d="M5.8 9h1.3M5.8 12h1.3M5.8 15h1.3" />
    </svg>
  );
}

export function PracticeV3EraserIcon(props: PracticeV3IconProps): ReactElement {
  return (
    <svg {...iconBase(props)}>
      <path d="m5.2 14.6 7.7-7.7a1.5 1.5 0 0 1 2.1 0l2.4 2.4a1.5 1.5 0 0 1 0 2.1L11 18H7.4l-2.2-2.2a.8.8 0 0 1 0-1.2Z" />
      <path d="M10 18h9" />
    </svg>
  );
}

export function PracticeV3TrendIcon(props: PracticeV3IconProps): ReactElement {
  return (
    <svg {...iconBase(props)}>
      <path d="M4 18V6M4 18h16" />
      <path d="m7.5 14 4-4 3 2.5 4.5-5.5" />
    </svg>
  );
}

export function PracticeV3LayersIcon(props: PracticeV3IconProps): ReactElement {
  return (
    <svg {...iconBase(props)}>
      <path d="m12 4.5 8.5 4.3-8.5 4.3-8.5-4.3L12 4.5Z" />
      <path d="m4.5 12.3 7.5 3.8 7.5-3.8" />
      <path d="m4.5 15.8 7.5 3.8 7.5-3.8" />
    </svg>
  );
}

export function PracticeV3InboxIcon(props: PracticeV3IconProps): ReactElement {
  return (
    <svg {...iconBase(props)}>
      <path d="M4.5 5.5h15v13h-15v-13Z" />
      <path d="M4.5 13.5H9l1.2 2h3.6l1.2-2h4.5" />
    </svg>
  );
}
