// The small custom icon set used by the redesign (replaces lucide-react on
// these pages). All decorative: aria-hidden, sized by the parent's CSS.
import type { ReactNode } from "react";

function Icon({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <svg
      className={className}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      {children}
    </svg>
  );
}

export const PhoneIcon = (p: { className?: string }) => (
  <Icon {...p}>
    <path d="M6.6 3.5h3l1.5 4-2 1.3a11 11 0 0 0 6.1 6.1l1.3-2 4 1.5v3a2 2 0 0 1-2.2 2A17 17 0 0 1 4.6 5.7a2 2 0 0 1 2-2.2z" />
  </Icon>
);

export const PinIcon = (p: { className?: string }) => (
  <Icon {...p}>
    <path d="M12 21s-7-6.1-7-11.5a7 7 0 0 1 14 0C19 14.9 12 21 12 21z" />
    <circle cx="12" cy="9.5" r="2.5" />
  </Icon>
);

export const ClockIcon = (p: { className?: string }) => (
  <Icon {...p}>
    <circle cx="12" cy="12" r="9" />
    <path d="M12 7v5l3 2" />
  </Icon>
);

export const SliceIcon = (p: { className?: string }) => (
  <Icon {...p}>
    <path d="M3.5 6.2c5.6-3.3 11.4-3.3 17 0L12 21.5z" />
    <path d="M5.3 9.3c4.5-2.2 8.9-2.2 13.4 0" />
    <circle cx="10.2" cy="12.6" r="1.1" />
    <circle cx="13.6" cy="15.4" r="1.1" />
  </Icon>
);

export const ArrowRightIcon = (p: { className?: string }) => (
  <Icon {...p}>
    <path d="M5 12h14M13 6l6 6-6 6" />
  </Icon>
);

export const ArrowLeftIcon = (p: { className?: string }) => (
  <Icon {...p}>
    <path d="M19 12H5M11 6l-6 6 6 6" />
  </Icon>
);

export const ArrowUpRightIcon = (p: { className?: string }) => (
  <Icon {...p}>
    <path d="M7 17 17 7M8 7h9v9" />
  </Icon>
);

export const FacebookIcon = (p: { className?: string }) => (
  <Icon {...p}>
    <path d="M15 3.5h-2.2A3.8 3.8 0 0 0 9 7.3V10H6.5v3.4H9V21h3.5v-7.6h2.6l.5-3.4h-3.1V7.6c0-.6.4-1 1-1H15z" />
  </Icon>
);

export const InstagramIcon = (p: { className?: string }) => (
  <Icon {...p}>
    <rect x="3.5" y="3.5" width="17" height="17" rx="5" />
    <circle cx="12" cy="12" r="4" />
    <circle cx="17.2" cy="6.8" r=".6" fill="currentColor" />
  </Icon>
);
