import type { CSSProperties } from "react";
import { SourceIcon } from "./SourceIcon";

// Original link symbols describe the destination's function, not its branding.
const code = "M8 6l-6 6 6 6m8-12 6 6-6 6M14 3l-4 18";
const tasks = "M3 6l2 2 4-5M3 16l2 2 4-5M13 6h8m-8 10h8";
const notes = "M5 3h14v18H5zM3 8h4m-4 8h4M11 8h4m-4 5h4";
export const taskPaths = {
  github: code,
  gitlab: "M6 4v16M6 15l12-7V4M15 4h6M3 4h6M3 20h6",
  linear: tasks,
};
const paths: Record<string, string> = {
  ...taskPaths,
  googledocs: "M5 3h14v18H5zM9 8h6m-6 4h6m-6 4h3",
  googlesheets: "M3 4h18v16H3zM3 9h18M3 14h18M10 9v11",
  googleslides: "M3 4h18v12H3zM12 16v5m-4 0h8M7 12l4-4 3 3 3-3",
  googleforms: "M5 3h14v18H5zM9 9h1m4 0h1m-6 6h1m4 0h1",
  googledrive: "M3 5h7l3 3h8v11H3zM3 11h18",
  googlecalendar: "M3 6h18v14H3zM3 11h18M8 3v5m8-5v5M8 15h3",
  googlemeet: "M3 6h12v12H3zM15 10l6-4v12l-6-4",
  gmail: "M3 5h18v14H3zM3 6l9 8 9-8",
  googlemaps: "M3 6l6-3 6 3 6-3v15l-6 3-6-3-6 3zM9 3v15m6-12v15",
  google: "M16 10a6.5 6.5 0 1 1-13 0 6.5 6.5 0 1 1 13 0M14 15l7 6",
  x: "M3 4h18v13H9l-5 4v-4H3zM8 10h8",
  youtube: "M7 4l13 8-13 8z",
  notion: notes,
  obsidian: notes,
  confluence: notes,
  jira: tasks,
  asana: tasks,
  todoist: tasks,
  clickup: tasks,
  figma: "M4 20l1-6L16 3l5 5-11 11zM13 6l5 5",
  npm: "M3 7l9-4 9 4v10l-9 4-9-4zM3 7l9 4 9-4M12 11v10",
  atlassian: "M3 4h18v16H3zM9 4v16M15 4v16",
  sentry: "M2 12h5l3-8 4 16 3-8h5",
};

export function BrandIcon({ service, size = 12, style }: { service: string; size?: number; style?: CSSProperties }) {
  if (service === "slack" || service === "discord") return <SourceIcon source={service} size={size} style={style} />;
  const common = {
    width: size,
    height: size,
    viewBox: "0 0 24 24",
    "aria-hidden": true as const,
    focusable: false as const,
    className: `brand-ic brand-ic-${service}`,
    "data-brand": service,
    style,
    fill: "none",
    stroke: "currentColor",
  };
  if (Object.hasOwn(paths, service)) {
    return (
      <svg {...common} strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
        <path d={paths[service]} />
      </svg>
    );
  }
  if (service === "linkedin") {
    return (
      <svg {...common} strokeWidth="2">
        <rect x="2.5" y="2.5" width="19" height="19" rx="4" />
        <circle cx="12" cy="9.5" r="3" />
        <path d="M6.5 18.5c1-3 3-4.5 5.5-4.5s4.5 1.5 5.5 4.5" strokeLinecap="round" />
      </svg>
    );
  }
  return (
    <svg {...common} strokeWidth="1.8">
      <circle cx="12" cy="12" r="9" />
      <path d="M3 12h18M12 3c2.5 2.7 3.8 5.7 3.8 9s-1.3 6.3-3.8 9c-2.5-2.7-3.8-5.7-3.8-9S9.5 5.7 12 3z" />
    </svg>
  );
}
