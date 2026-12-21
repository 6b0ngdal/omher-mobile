import type { CSSProperties } from "react";

// Original session symbols: a thread, voice activity, a message and a clock.
export const MARKED = ["slack", "discord", "telegram", "cron"] as const;

/** Decorative: the adjacent label identifies the source. */
export function SourceIcon({ source, size = 12, style }: { source: string; size?: number; style?: CSSProperties }) {
  const common = {
    width: size,
    height: size,
    viewBox: "0 0 24 24",
    "aria-hidden": true as const,
    focusable: false as const,
    className: `src-ic src-ic-${source}`,
    "data-src": source,
    style,
    fill: "none",
    stroke: "currentColor",
    strokeWidth: 2.2,
    strokeLinecap: "round" as const,
    strokeLinejoin: "round" as const,
  };
  switch (source) {
    case "slack":
      return <svg {...common}><path d="M3 4h14v10h-7l-5 4v-4H3zM9 8h4M21 9v10h-3v2l-4-2h-2" /></svg>;
    case "discord":
      return <svg {...common}><path d="M3 10v4m4-8v12m5-15v18m5-13v8m4-6v4" /></svg>;
    case "telegram":
      return <svg {...common}><path d="M3 4h18v13h-4v4l-6-4H3zM8 9h8m-8 4h4" /></svg>;
    case "cron":
      return (
        <svg {...common}>
          <circle cx="12" cy="12" r="9" />
          <path d="M12 7v5l3 2" />
        </svg>
      );
    default:
      return <svg {...common}><circle cx="12" cy="12" r="5" fill="currentColor" stroke="none" /></svg>;
  }
}
