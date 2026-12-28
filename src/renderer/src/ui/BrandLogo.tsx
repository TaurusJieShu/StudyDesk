import type { ReactElement } from 'react';
import type { BrandLogoId } from '../../../shared/settings';

export interface BrandLogoOption {
  id: BrandLogoId;
  name: string;
  tagline: string;
}

export const BRAND_LOGO_OPTIONS: readonly BrandLogoOption[] = [
  { id: 'fox', name: '折纸狐狸', tagline: '敏锐捕手 · 默认图标' },
  { id: 'owl', name: '纸间猫头鹰', tagline: '专注夜读与知识萃取' },
  { id: 'bear', name: '纸间小熊', tagline: '温润书桌陪伴' },
  { id: 'cat', name: '安静小猫', tagline: '轻盈灵巧陪读' }
];

interface BrandLogoProps {
  variant?: BrandLogoId;
  size?: number;
  className?: string;
}

export function BrandLogo({ variant = 'fox', size = 28, className }: BrandLogoProps): ReactElement {
  if (variant === 'owl') {
    return (
      <svg
        width={size}
        height={size}
        viewBox="0 0 64 64"
        fill="none"
        className={className}
        aria-hidden="true"
        focusable="false"
      >
        <rect width="64" height="64" rx="16" fill="#1F6F5C" />
        <path
          d="M17 18L24 23C26.5 21.8 29.2 21.2 32 21.2C34.8 21.2 37.5 21.8 40 23L47 18V36C47 45.2 40.3 51 32 51C23.7 51 17 45.2 17 36V18Z"
          fill="#FAF6EF"
        />
        <circle cx="25.5" cy="32.5" r="5" fill="#1F6F5C" />
        <circle cx="38.5" cy="32.5" r="5" fill="#1F6F5C" />
        <circle cx="26.5" cy="31.5" r="1.8" fill="#FAF6EF" />
        <circle cx="39.5" cy="31.5" r="1.8" fill="#FAF6EF" />
        <path d="M29.2 38.5L32 42.5L34.8 38.5H29.2Z" fill="#D96B38" />
      </svg>
    );
  }

  if (variant === 'bear') {
    return (
      <svg
        width={size}
        height={size}
        viewBox="0 0 64 64"
        fill="none"
        className={className}
        aria-hidden="true"
        focusable="false"
      >
        <rect width="64" height="64" rx="16" fill="#1F6F5C" />
        <circle cx="20.5" cy="22" r="6.5" fill="#FAF6EF" />
        <circle cx="43.5" cy="22" r="6.5" fill="#FAF6EF" />
        <circle cx="20.5" cy="22" r="3" fill="#D96B38" fillOpacity="0.72" />
        <circle cx="43.5" cy="22" r="3" fill="#D96B38" fillOpacity="0.72" />
        <ellipse cx="32" cy="35" rx="16.5" ry="14.5" fill="#FAF6EF" />
        <circle cx="25.8" cy="33" r="2.4" fill="#1F6F5C" />
        <circle cx="38.2" cy="33" r="2.4" fill="#1F6F5C" />
        <ellipse cx="32" cy="39.5" rx="5.6" ry="4.2" fill="#EDE4D4" />
        <path
          d="M29.4 37.8C29.4 37.2 30.6 36.8 32 36.8C33.4 36.8 34.6 37.2 34.6 37.8C34.6 38.8 33.4 40 32 40C30.6 40 29.4 38.8 29.4 37.8Z"
          fill="#1F6F5C"
        />
      </svg>
    );
  }

  if (variant === 'cat') {
    return (
      <svg
        width={size}
        height={size}
        viewBox="0 0 64 64"
        fill="none"
        className={className}
        aria-hidden="true"
        focusable="false"
      >
        <rect width="64" height="64" rx="16" fill="#1F6F5C" />
        <path
          d="M18 17L26 24.5C27.9 23.9 29.9 23.6 32 23.6C34.1 23.6 36.1 23.9 38 24.5L46 17L47.5 34.5C47.5 43.2 40.6 49 32 49C23.4 49 16.5 43.2 16.5 34.5L18 17Z"
          fill="#FAF6EF"
        />
        <path
          d="M23 34.5C24 32.5 26.8 32.5 27.8 34.5"
          stroke="#1F6F5C"
          strokeWidth="2.6"
          strokeLinecap="round"
        />
        <path
          d="M36.2 34.5C37.2 32.5 40 32.5 41 34.5"
          stroke="#1F6F5C"
          strokeWidth="2.6"
          strokeLinecap="round"
        />
        <path
          d="M30 39L32 41.2L34 39"
          stroke="#D96B38"
          strokeWidth="2.2"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    );
  }

  // Default: Origami Fox (chosen by Jie)
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 64 64"
      fill="none"
      className={className}
      aria-hidden="true"
      focusable="false"
    >
      <rect width="64" height="64" rx="16" fill="#1F6F5C" />
      <path d="M16 16L27 25H37L48 16L46 37L32 50L18 37L16 16Z" fill="#FAF6EF" />
      <path d="M16 16L25 24L18.5 31L16 16Z" fill="#D96B38" />
      <path d="M48 16L39 24L45.5 31L48 16Z" fill="#D96B38" />
      <circle cx="25.5" cy="34.5" r="2.6" fill="#1F6F5C" />
      <circle cx="38.5" cy="34.5" r="2.6" fill="#1F6F5C" />
      <path d="M29 42.5L32 46L35 42.5H29Z" fill="#1F6F5C" />
    </svg>
  );
}
