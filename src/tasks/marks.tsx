import { taskPaths } from "../ui/brandIcons";
import type { TaskSource } from "./types";

export function SourceMark({ source, size = 13 }: { source: TaskSource; size?: number }) {
  return (
    <svg className="tk-mark" data-source={source} width={size} height={size} viewBox="0 0 24 24" fill="none"
      stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
      <path d={taskPaths[source]} />
    </svg>
  );
}

/** A list: three short lines with a dot before each. */
export function ListIcon() {
  return (
    <svg viewBox="0 0 16 16" width="16" height="14" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" aria-hidden="true">
      <path d="M6 4h7M6 8h7M6 12h7" />
      <circle cx="3" cy="4" r=".6" fill="currentColor" />
      <circle cx="3" cy="8" r=".6" fill="currentColor" />
      <circle cx="3" cy="12" r=".6" fill="currentColor" />
    </svg>
  );
}

/** A 2x2 overview grid mark for the at-a-glance multi-bot threads view. */
export function ThreadsGridIcon() {
  return (
    <svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinejoin="round" aria-hidden="true">
      <rect x="2" y="2" width="4.8" height="4.8" rx="1" />
      <rect x="9.2" y="2" width="4.8" height="4.8" rx="1" />
      <rect x="2" y="9.2" width="4.8" height="4.8" rx="1" />
      <rect x="9.2" y="9.2" width="4.8" height="4.8" rx="1" />
    </svg>
  );
}

/** Overlapping speech bubbles mark for hosted Multi-Bot Rooms. */
export function RoomsIcon() {
  return (
    <svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M2.2 3.6c0-.8.7-1.4 1.5-1.4h6.1c.8 0 1.5.6 1.5 1.4v4.1c0 .8-.7 1.4-1.5 1.4H5.6L3 11.2V9.1h-.1c-.4 0-.7-.3-.7-.7V3.6z" />
      <path d="M11.3 6.2h1.2c.7 0 1.3.6 1.3 1.3v3.3c0 .6-.4 1.1-1 1.2v1.8l-2-1.6H7.2c-.6 0-1.1-.4-1.2-1" />
    </svg>
  );
}

/** An issue's state mark (Octicons issue-opened / issue-closed shapes, drawn as circles here). */
export function IssueMark({ state }: { state: string }) {
  return (
    <svg className="tk-issue" data-state={state} viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
      <circle cx="8" cy="8" r="6.25" />
      {state === "closed" ? <path d="M5.5 8.2l1.7 1.7 3.3-3.4" strokeLinecap="round" strokeLinejoin="round" /> : <circle cx="8" cy="8" r="1.2" fill="currentColor" stroke="none" />}
    </svg>
  );
}
