'use client';

// The vexto mark: five V-shaped rhythmic acoustic bars with a top dot on a blue gradient square,
// paired with the vexto wordmark. The top bar shows the mark alone, carrying the name for screen
// readers.
import { useId } from 'react';

export type BrandProps = {
  size?: 'small' | 'big';
  showName?: boolean;
};

export function Brand({ size = 'small', showName = true }: BrandProps) {
  const gradientId = useId();
  const big = size === 'big';
  const mark = (
    <svg
      aria-hidden="true"
      focusable="false"
      viewBox="0 0 64 64"
      className={`flex-none ${big ? 'h-[34px] w-[34px]' : 'h-[26px] w-[26px]'}`}
    >
      <defs>
        <linearGradient id={gradientId} x1="0" y1="0" x2="1" y2="1">
          <stop offset="0%" stopColor="#2E6AD2" />
          <stop offset="100%" stopColor="#1D4B9A" />
        </linearGradient>
      </defs>
      <rect width="64" height="64" rx="15" fill={`url(#${gradientId})`} />
      <rect x="11" y="15" width="6.5" height="22" rx="3.25" fill="#FFFFFF" />
      <rect x="20" y="23" width="6.5" height="21" rx="3.25" fill="#FFFFFF" />
      <rect x="28.75" y="31" width="6.5" height="19" rx="3.25" fill="#9FC2FF" />
      <rect x="37.5" y="23" width="6.5" height="21" rx="3.25" fill="#FFFFFF" />
      <rect x="46.5" y="15" width="6.5" height="22" rx="3.25" fill="#FFFFFF" />
      <circle cx="32" cy="19.5" r="3.6" fill="#FFFFFF" />
    </svg>
  );
  if (!showName) {
    return (
      <span role="img" aria-label="vexto" className="flex flex-none">
        {mark}
      </span>
    );
  }
  return (
    <span
      className={`flex flex-none items-center gap-1.5 font-[650] tracking-[-0.4px] ${
        big ? 'justify-center text-xl' : 'text-[13px]'
      }`}
    >
      {mark}
      <span>vexto</span>
    </span>
  );
}
