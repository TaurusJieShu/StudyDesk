import type { ReactElement, SVGProps } from 'react';

export type PracticeV2IconProps = Omit<SVGProps<SVGSVGElement>, 'children'> & {
  size?: number;
};

function iconBase({
  size = 16,
  strokeWidth = 1.6,
  ...rest
}: PracticeV2IconProps): SVGProps<SVGSVGElement> {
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

export function PracticeV2ArrowLeftIcon(props: PracticeV2IconProps): ReactElement {
  return (
    <svg {...iconBase(props)}>
      <path d="M19 12H5" />
      <path d="m11 6-6 6 6 6" />
    </svg>
  );
}

export function PracticeV2ArrowRightIcon(props: PracticeV2IconProps): ReactElement {
  return (
    <svg {...iconBase(props)}>
      <path d="M5 12h14" />
      <path d="m13 6 6 6-6 6" />
    </svg>
  );
}

export function PracticeV2PlayIcon(props: PracticeV2IconProps): ReactElement {
  return (
    <svg {...iconBase(props)}>
      <path d="M8.5 5.5v13l10-6.5-10-6.5Z" />
    </svg>
  );
}

export function PracticeV2PauseIcon(props: PracticeV2IconProps): ReactElement {
  return (
    <svg {...iconBase(props)}>
      <path d="M9 5v14M15 5v14" />
    </svg>
  );
}

export function PracticeV2CheckIcon(props: PracticeV2IconProps): ReactElement {
  return (
    <svg {...iconBase(props)}>
      <path d="m5 12.5 4.5 4.5L19 7" />
    </svg>
  );
}

export function PracticeV2ChevronRightIcon(props: PracticeV2IconProps): ReactElement {
  return (
    <svg {...iconBase(props)}>
      <path d="m9 6 6 6-6 6" />
    </svg>
  );
}

export function PracticeV2ChevronDownIcon(props: PracticeV2IconProps): ReactElement {
  return (
    <svg {...iconBase(props)}>
      <path d="m6 9 6 6 6-6" />
    </svg>
  );
}

export function PracticeV2SettingsIcon(props: PracticeV2IconProps): ReactElement {
  return (
    <svg {...iconBase(props)}>
      <circle cx="12" cy="12" r="3" />
      <path d="M19.4 15a1.7 1.7 0 0 0 .34 1.87l.06.06-2.83 2.83-.06-.06a1.7 1.7 0 0 0-1.87-.34 1.7 1.7 0 0 0-1.04 1.56V21h-4v-.08A1.7 1.7 0 0 0 8.96 19.4a1.7 1.7 0 0 0-1.87.34l-.06.06-2.83-2.83.06-.06A1.7 1.7 0 0 0 4.6 15a1.7 1.7 0 0 0-1.56-1.04H3v-4h.08A1.7 1.7 0 0 0 4.6 8.9a1.7 1.7 0 0 0-.34-1.86l-.06-.06 2.83-2.83.06.06A1.7 1.7 0 0 0 8.96 4.6a1.7 1.7 0 0 0 1.04-1.56V3h4v.08A1.7 1.7 0 0 0 15.04 4.6a1.7 1.7 0 0 0 1.87-.34l.06-.06 2.83 2.83-.06.06A1.7 1.7 0 0 0 19.4 8.9a1.7 1.7 0 0 0 1.56 1.04H21v4h-.08A1.7 1.7 0 0 0 19.4 15Z" />
    </svg>
  );
}

export function PracticeV2SkipIcon(props: PracticeV2IconProps): ReactElement {
  return (
    <svg {...iconBase(props)}>
      <path d="m5 6 8 6-8 6V6Z" />
      <path d="M19 5.5v13" />
    </svg>
  );
}

export function PracticeV2ClockIcon(props: PracticeV2IconProps): ReactElement {
  return (
    <svg {...iconBase(props)}>
      <circle cx="12" cy="12" r="8.5" />
      <path d="M12 7.5V12l3 2" />
    </svg>
  );
}

export function PracticeV2SourceIcon(props: PracticeV2IconProps): ReactElement {
  return (
    <svg {...iconBase(props)}>
      <path d="M5 4.5h9.5L19 9v10.5H5V4.5Z" />
      <path d="M14.5 4.5V9H19" />
      <path d="M8.5 13h7M8.5 16h4.5" />
    </svg>
  );
}

export function PracticeV2ExportIcon(props: PracticeV2IconProps): ReactElement {
  return (
    <svg {...iconBase(props)}>
      <path d="M12 15V4" />
      <path d="m8 8 4-4 4 4" />
      <path d="M5 13.5V19a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-5.5" />
    </svg>
  );
}

export function PracticeV2NoteIcon(props: PracticeV2IconProps): ReactElement {
  return (
    <svg {...iconBase(props)}>
      <path d="M5 4.5h14v15H5a1 1 0 0 1-1-1v-13a1 1 0 0 1 1-1Z" />
      <path d="M8 9h8M8 12.5h8M8 16h5" />
    </svg>
  );
}

export function PracticeV2SummaryIcon(props: PracticeV2IconProps): ReactElement {
  return (
    <svg {...iconBase(props)}>
      <path d="M5 20V10M12 20V4M19 20v-7" />
    </svg>
  );
}

export function PracticeV2RefreshIcon(props: PracticeV2IconProps): ReactElement {
  return (
    <svg {...iconBase(props)}>
      <path d="M19 12a7 7 0 1 1-2.1-5" />
      <path d="M19 4.5V9h-4.5" />
    </svg>
  );
}

export function PracticeV2TargetIcon(props: PracticeV2IconProps): ReactElement {
  return (
    <svg {...iconBase(props)}>
      <circle cx="12" cy="12" r="8" />
      <circle cx="12" cy="12" r="3" />
      <path d="M12 2v3M12 19v3M2 12h3M19 12h3" />
    </svg>
  );
}

export function PracticeV2AlertIcon(props: PracticeV2IconProps): ReactElement {
  return (
    <svg {...iconBase(props)}>
      <path d="M12 4 21 20H3L12 4Z" />
      <path d="M12 10v4.5M12 17.2h.01" />
    </svg>
  );
}

export function PracticeV2CloseIcon(props: PracticeV2IconProps): ReactElement {
  return (
    <svg {...iconBase(props)}>
      <path d="m6 6 12 12M18 6 6 18" />
    </svg>
  );
}
