import type { ReactNode } from "react";

/**
 * Local keyboard icon. Kept next to the mobile input code because the shared
 * Icon component is not part of the mobile input change.
 */
export function KeyboardIcon({ size = 18 }: { size?: number }): ReactNode {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      <rect x="2.5" y="6" width="19" height="12" rx="2.5" />
      <path d="M6.5 10h.01M9.5 10h.01M12.5 10h.01M15.5 10h.01M18 10h.01" />
      <path d="M7.5 14h9" />
    </svg>
  );
}
