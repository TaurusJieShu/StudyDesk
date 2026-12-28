import type { ReactElement, ReactNode } from 'react';

export interface DeskIconProps {
  size?: number;
  className?: string;
}

function ThinIcon({
  size = 16,
  className,
  children
}: DeskIconProps & { children: ReactNode }): ReactElement {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 20 20"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.6}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
      className={className}
    >
      {children}
    </svg>
  );
}

export function SearchIcon(props: DeskIconProps): ReactElement {
  return (
    <ThinIcon {...props}>
      <circle cx="8.75" cy="8.75" r="5.25" />
      <path d="M12.75 12.75 16.5 16.5" />
    </ThinIcon>
  );
}

export function WebVideoIcon(props: DeskIconProps): ReactElement {
  return (
    <ThinIcon {...props}>
      <circle cx="10" cy="10" r="7" />
      <path d="M3.4 8.1h13.2M3.4 11.9h13.2" />
      <path d="M10 3c2 1.8 3.1 4.2 3.1 7s-1.1 5.2-3.1 7c-2-1.8-3.1-4.2-3.1-7S8 4.8 10 3Z" />
    </ThinIcon>
  );
}

export function LocalVideoIcon(props: DeskIconProps): ReactElement {
  return (
    <ThinIcon {...props}>
      <rect x="2.5" y="4" width="15" height="12" rx="2.5" />
      <path d="M8.2 7.4 12.6 10l-4.4 2.6V7.4Z" />
    </ThinIcon>
  );
}

export function VaultVideoIcon(props: DeskIconProps): ReactElement {
  return (
    <ThinIcon {...props}>
      <rect x="3" y="3.5" width="14" height="13" rx="2.5" />
      <path d="M7.2 3.5v13M10.2 8.1 13 10l-2.8 1.9V8.1Z" />
    </ThinIcon>
  );
}

export function CheckIcon(props: DeskIconProps): ReactElement {
  return (
    <ThinIcon {...props}>
      <path d="M4.2 10.4 8.1 14.2 15.8 6" />
    </ThinIcon>
  );
}

export function PlusIcon(props: DeskIconProps): ReactElement {
  return (
    <ThinIcon {...props}>
      <path d="M10 4.2v11.6M4.2 10h11.6" />
    </ThinIcon>
  );
}

export function CloseIcon(props: DeskIconProps): ReactElement {
  return (
    <ThinIcon {...props}>
      <path d="M5.2 5.2 14.8 14.8M14.8 5.2 5.2 14.8" />
    </ThinIcon>
  );
}

export function MoreIcon(props: DeskIconProps): ReactElement {
  return (
    <ThinIcon {...props}>
      <circle cx="4.5" cy="10" r="1" fill="currentColor" stroke="none" />
      <circle cx="10" cy="10" r="1" fill="currentColor" stroke="none" />
      <circle cx="15.5" cy="10" r="1" fill="currentColor" stroke="none" />
    </ThinIcon>
  );
}
