import { stages } from "../journey.mjs";

const names = ["Check this PC", "Prepare tools", "Link account", "Connect phone", "First reply"];
const statuses = {
  running: "In progress", waiting: "Waiting", recovering: "Recovering", user: "Your turn",
  verified: "Verified", skipped: "Already ready", blocked: "Check failed", cancelled: "Cancelled",
};
const tasks = {
  "choose-account": "Choose an account", "check-power": "Check PC sleep settings",
  "check-network": "Check your internet connection", "keep-version": "Keep the installed version",
  "choose-host": "Choose a PC", "check-coexistence": "Check compatibility with the existing app",
  "choose-profile": "Choose a bot", "review-settings": "Review conflicting settings",
  "review-profile": "Check bot settings", "connect-account": "Sign in through your browser",
  "review-work": "Review work in progress", "review-update": "Decide whether to update",
  "review-restart": "Decide whether to restart", "choose-target": "Choose the PC and bot again",
  "show-guide": "Check supported devices", "check-permission": "Check permission to run the app",
  "verify-release": "Verify the official release", "prepare-tools": "Check tools in the setup window",
  "connect-phone": "Connect your phone", "send-first-message": "Send your first phone message",
  recheck: "Retry in the setup window", resume: "Resume in the setup window",
};
const reasons = {
  "same-version": "Already installed", "other-owner": "Work belongs to another account",
  "work-owner-unknown": "Unknown work owner", "host-unknown": "PC status unknown",
  "newer-installed": "Newer version installed", "settings-conflict": "Conflicting settings",
  "incomplete-profile": "Incomplete bot settings", "selection-changed": "Selection changed",
  "wrong-host": "Wrong PC", unsupported: "Support unverified", permission: "Permission required",
  busy: "Work in progress", stopped: "App stopped", older: "Older version installed",
  "remote-desktop": "Using another PC", desktop: "Existing app detected",
  interrupted: "Checking recovery",
};
const idle = "No action needed";
// Fixed text for an update paused because the agent runs inside Mobile.
const handover = "Repeat setup with an AI outside Mobile";
const positive = n => Number.isSafeInteger(n) && n > 0;
const pending = status => ["running", "waiting", "recovering"].includes(status);
const unavailable = Object.freeze({
  state: "unknown", title: "Progress unavailable", action: "Check the setup window",
  count: "", hint: "Last step unknown", history: Object.freeze(["No history available"]),
  lines: Object.freeze(["Progress unavailable", "Last step unknown", "Check the setup window"]),
});

function describe(view) {
  const { event, stalled, lastCheckedAt, canCancel } = view;
  const { stage, status, next, reason } = event;
  const paused = stage === "prepare" && status === "user" &&
    reason === "agent-inside-mobile" && next === "continue-outside-mobile";
  const position = stages.indexOf(stage);
  const done = status === "verified" || status === "skipped";
  if (event.version !== 1 || !positive(event.attempt) || !positive(event.sequence) ||
      position < 0 || !Object.hasOwn(statuses, status) ||
      (done && (typeof event.evidence !== "string" || !/^[a-f0-9]{64}$/.test(event.evidence))) ||
      (stage === "reply" && status === "skipped")) throw new TypeError("Invalid journey view");

  const slow = stalled && pending(status);
  const label = slow ? "Delayed response" : Object.hasOwn(reasons, reason) ? reasons[reason] : statuses[status];
  const title = `${names[position]} · ${label}`;
  let action = idle;
  if (slow && canCancel) action = "You can cancel in the setup window";
  else if (paused) action = handover;
  else if (["blocked", "cancelled", "user"].includes(status)) {
    action = `Action: ${Object.hasOwn(tasks, next) ? tasks[next] : "Check the setup window"}`;
  }
  const following = names[position + 1];
  const hint = slow
    ? `Last checked ${new Date(lastCheckedAt).toTimeString().slice(0, 8)}`
    : following && !paused && !["blocked", "cancelled"].includes(status) ? `Next: ${following}` : "";
  return { title, action, hint, done, position, state: slow ? "stalled" : status };
}

// One instance per installation target. Supply each journey.view() after a
// transition, and again on a stall. Neither display owns a journey lease.
export function createProgress() {
  let current;
  let card;
  let history = [];
  const confirmed = new Set();
  const listeners = new Set();
  function update(view) {
    let event = view.event;
    if (!event) {
      if (card === unavailable || current?.status === "cancelled" ||
          (current?.stage === "reply" && current.status === "verified")) return false;
      card = unavailable;
      for (const listener of listeners) listener(card);
      return true;
    }
    const same = current?.attempt === event.attempt;
    if (current && event.attempt < current.attempt) return false;
    if (same) {
      if (event.sequence < current.sequence || current.status === "cancelled") return false;
      if (event.sequence === current.sequence) {
        // A stall changes the view without advancing the checkpoint.
        if (card !== unavailable && !(view.stalled && pending(current.status) && card.state !== "stalled")) return false;
        event = current;
      }
    }
    const { title, action, hint, done, state, position } = describe({ ...view, event });
    if (!same) history = [];
    if (!same || position === 0 || event.sequence > current.sequence + 1) confirmed.clear();
    if (done) confirmed.add(position);
    const count = `${confirmed.size}/5 checked`;
    const lines = Object.freeze([title, [count, hint].filter(Boolean).join(" · "), action]);
    current = event;
    if (same && state === card.state && lines.every((line, i) => line === card.lines[i])) return false;
    history = [...history, title];
    card = Object.freeze({ state, title, action, hint, count, lines, history: Object.freeze(history) });
    for (const listener of listeners) listener(card);
    return true;
  }
  function subscribe(listener) {
    if (card) listener(card);
    listeners.add(listener);
    return () => listeners.delete(listener);
  }
  return Object.freeze({ update, read: () => card, subscribe });
}
