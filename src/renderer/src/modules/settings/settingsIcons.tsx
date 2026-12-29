import type { ReactElement, SVGProps } from 'react';

type IconProps = SVGProps<SVGSVGElement> & { size?: number };

function base(props: IconProps): SVGProps<SVGSVGElement> {
  const { size = 16, ...rest } = props;
  return {
    width: size,
    height: size,
    viewBox: '0 0 20 20',
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 1.5,
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
    'aria-hidden': true,
    ...rest
  };
}

export function BackArrowIcon(props: IconProps): ReactElement {
  return (
    <svg {...base(props)}>
      <path d="M12.5 4.5L7 10l5.5 5.5" />
      <path d="M7.5 10H16" />
    </svg>
  );
}

export function SearchIcon(props: IconProps): ReactElement {
  return (
    <svg {...base(props)}>
      <circle cx="8.75" cy="8.75" r="5.25" />
      <path d="m12.75 12.75 3.5 3.5" />
    </svg>
  );
}

export function CloseIcon(props: IconProps): ReactElement {
  return (
    <svg {...base(props)}>
      <path d="m6 6 8 8M14 6l-8 8" />
    </svg>
  );
}

export function KeyboardIcon(props: IconProps): ReactElement {
  return (
    <svg {...base(props)}>
      <rect x="2.5" y="4.5" width="15" height="11" rx="2.2" />
      <path d="M5.5 8h.01M8 8h.01M10.5 8h.01M13 8h.01M5.5 10.5h.01M14.5 8h.01M14.5 10.5h.01M6 12.5h8" />
    </svg>
  );
}

export function PaletteIcon(props: IconProps): ReactElement {
  return (
    <svg {...base(props)}>
      <path d="M10 2.75a7.25 7.25 0 1 0 0 14.5h.75a1.6 1.6 0 0 0 1.1-2.75 1.2 1.2 0 0 1 .85-2.05h1.55a3 3 0 0 0 3-3.1A7.2 7.2 0 0 0 10 2.75Z" />
      <circle cx="6.2" cy="9.5" r=".7" fill="currentColor" />
      <circle cx="7.3" cy="6.3" r=".7" fill="currentColor" />
      <circle cx="11.2" cy="5.9" r=".7" fill="currentColor" />
      <circle cx="14.2" cy="8.2" r=".7" fill="currentColor" />
    </svg>
  );
}

export function SlidersIcon(props: IconProps): ReactElement {
  return (
    <svg {...base(props)}>
      <path d="M3.5 6h13M3.5 10h13M3.5 14h13" />
      <circle cx="7" cy="6" r="1.8" fill="#fffdf9" />
      <circle cx="13" cy="10" r="1.8" fill="#fffdf9" />
      <circle cx="8.5" cy="14" r="1.8" fill="#fffdf9" />
    </svg>
  );
}

export function DatabaseIcon(props: IconProps): ReactElement {
  return (
    <svg {...base(props)}>
      <ellipse cx="10" cy="4.75" rx="6.5" ry="2.25" />
      <path d="M3.5 4.75v5.25c0 1.25 2.9 2.25 6.5 2.25s6.5-1 6.5-2.25V4.75" />
      <path d="M3.5 10v5.25c0 1.25 2.9 2.25 6.5 2.25s6.5-1 6.5-2.25V10" />
    </svg>
  );
}

export function WaveIcon(props: IconProps): ReactElement {
  return (
    <svg {...base(props)}>
      <path d="M3 10h1.2M6 6.8v6.4M9 4v12M12 6.8v6.4M15 8.4v3.2M17 10h.5" />
    </svg>
  );
}

export function SparklesIcon(props: IconProps): ReactElement {
  return (
    <svg {...base(props)}>
      <path d="m10 3 1.7 4.3L16 9l-4.3 1.7L10 15l-1.7-4.3L4 9l4.3-1.7L10 3Z" />
      <path d="m15.5 13 .8 1.7 1.7.8-1.7.8-.8 1.7-.8-1.7-1.7-.8 1.7-.8.8-1.7Z" />
    </svg>
  );
}

export function LinkIcon(props: IconProps): ReactElement {
  return (
    <svg {...base(props)}>
      <path d="m8.5 11.5 3-3" />
      <path d="m7 12.5-1.2 1.2a2.8 2.8 0 0 1-4-4L3 8.5a2.8 2.8 0 0 1 4 0" transform="translate(1.5 -1)" />
      <path d="m13 7.5 1.2-1.2a2.8 2.8 0 0 1 4 4L17 11.5a2.8 2.8 0 0 1-4 0" transform="translate(-1.5 1)" />
    </svg>
  );
}

export function PulseIcon(props: IconProps): ReactElement {
  return (
    <svg {...base(props)}>
      <path d="M2.5 10h3l2.2-5.5 4.2 11 2.2-5.5h3.4" />
    </svg>
  );
}

export function RefreshIcon(props: IconProps): ReactElement {
  return (
    <svg {...base(props)}>
      <path d="M16 9.8A6 6 0 1 1 14.5 5.6" />
      <path d="M16 3.5v3.6h-3.6" />
    </svg>
  );
}

export function FolderIcon(props: IconProps): ReactElement {
  return (
    <svg {...base(props)}>
      <path d="M2.5 6.2A1.7 1.7 0 0 1 4.2 4.5h3.6l1.7 1.8h6.3a1.7 1.7 0 0 1 1.7 1.7v6.8a1.7 1.7 0 0 1-1.7 1.7H4.2a1.7 1.7 0 0 1-1.7-1.7V6.2Z" />
    </svg>
  );
}

export function ChevronDownIcon(props: IconProps): ReactElement {
  return (
    <svg {...base(props)}>
      <path d="m5.5 7.75 4.5 4.5 4.5-4.5" />
    </svg>
  );
}

export function CheckIcon(props: IconProps): ReactElement {
  return (
    <svg {...base(props)}>
      <path d="m4.5 10.5 3.5 3.5 7.5-7.5" />
    </svg>
  );
}
