import { fileURLToPath } from "node:url";
import { openJourney } from "./journey.mjs";
import { runSetup } from "./run.mjs";

// The one place an installing agent starts. It adds the agent-facing order
// from INSTALL-AGENT.md around runSetup and never widens what runSetup allows.
// Agents pass this id to show they followed the published guide. A missing
// id is the no-discovery case: nothing is inspected or changed.
export const GUIDE = "bongdal-pocket-install-agent/1";
export const steps = Object.freeze(["guide", "pc", "runner", "inspect", "ask", "change", "verify", "summary"]);

const setupFields = ["mode", "request", "probe", "host", "source", "pin", "pkg", "now", "connection", "signal", "checkpoint"];
const entryFields = ["guide", "tool", "answers", "operation", "progress"];
const toolFields = ["id", "onTarget", "canRun", "insideMobile"];
const secretName = /token|secret|password|passphrase|credential|cookie|api.?key|private.?key/i;

function out(step, status, reason, next, details = {}) {
  return Object.freeze({
    step, status, reason, next, ask: null, handover: null, summary: null, setup: null, progress: null,
    supported: false, live: "unverified", ...details,
  });
}

// Only a checkpoint the journey actually published reaches the card. A
// refusal, a question or a waiting second agent leaves the card as it was.
// The card is a display: if it fails, the setup result still stands and says
// the card couldn't show it.
function report(progress, event, now) {
  if (!progress || !event) return null;
  try {
    progress.update({ event, lastCheckedAt: now(), stalled: false, canCancel: true });
    return "shown";
  } catch {
    return "failed";
  }
}

// Handing a restart to an agent outside Mobile pauses the run on the person.
// Publish that pause through the journey so any card, now or reopened later
// from the checkpoint event alone, shows the same action until resumed.
// A second runner holding the journey means nothing is published.
function pause(request, now) {
  const journey = openJourney(request, now);
  try {
    if (!journey.owner) return null;
    const started = journey.advance(journey.view().event, "start");
    if (started?.stage !== "prepare") return null;
    return journey.advance(started, "handover");
  } finally {
    journey.close?.();
  }
}

function outcome(setup, answers, tool) {
  const later = { setup };
  if (setup.status === "user" && setup.reason === "restart-deferred") {
    if (answers.restart === "now" && tool.insideMobile === true) {
      // Restarting Mobile would stop the agent doing the restart. Nothing
      // changed yet; an agent outside Mobile repeats the same request.
      return out("ask", "handover", "agent-inside-mobile", "continue-outside-mobile", {
        ...later, handover: Object.freeze({ from: tool.id, resume: "same-request", answers: { restart: "now" } }),
      });
    }
    if (answers.restart === "later") return out("ask", "user", "update-later", "stop", later);
    return out("ask", "user", "restart-deferred", "answer-restart", {
      ...later, ask: Object.freeze({ id: "restart", jobs: setup.jobs, impact: setup.impact, choices: ["now", "later"] }),
    });
  }
  switch (setup.status) {
    case "fixture":
      // runSetup keeps the phone handoff closed, so a ready PC is never a
      // connected phone and never a first reply.
      return out("summary", "fixture", setup.reason, setup.next, {
        ...later, summary: Object.freeze({
          version: setup.version, action: setup.reason, connection: setup.connection,
          phone: "not-connected", firstReply: "unconfirmed",
        }),
      });
    case "waiting":
      return out("runner", "waiting", "another-runner", "wait", later);
    case "cancelled":
      return out("change", "cancelled", "cancelled", "resume", later);
    case "recovering":
      return out("change", "recovering", setup.reason, "ask-again", later);
    case "critical":
      return out("verify", "critical", setup.reason, setup.next, later);
    default:
      return out(setup.restored ? "verify" : "inspect", setup.status, setup.reason, setup.next, later);
  }
}

// Trusted local API. Outside fixture mode it forwards nothing, so runSetup
// closes before any caller input is read.
export async function startSetup(options = {}) {
  if (options.mode !== "fixture") {
    const setup = await runSetup();
    return out("guide", setup.status, setup.reason, setup.next, { setup });
  }
  const { guide, tool, answers = {}, operation = "apply", progress } = options;
  if (guide !== GUIDE) return out("guide", "user", "guide-unread", "read-guide");
  if (tool?.onTarget !== true || tool.canRun !== true) return out("pc", "user", "read-only-tool", "use-agent-on-pc");
  if (typeof tool.id !== "string" || !/^[a-z0-9][a-z0-9-]{0,39}$/.test(tool.id)) {
    return out("pc", "blocked", "tool-unnamed", "name-tool");
  }
  const keys = [options, tool, answers, options.request ?? {}].flatMap(Object.keys);
  if (keys.some(key => secretName.test(key))) return out("runner", "blocked", "secret-refused", "remove-secret");
  if (Object.keys(options).some(key => !setupFields.includes(key) && !entryFields.includes(key)) ||
      Object.keys(tool).some(key => !toolFields.includes(key)) ||
      Object.keys(answers).some(key => key !== "restart") ||
      (progress !== undefined && typeof progress?.update !== "function")) {
    return out("runner", "blocked", "unknown-option", "recheck");
  }
  if (!["apply", "cancel"].includes(operation)) return out("runner", "blocked", "scope", "recheck");
  if (answers.restart !== undefined && !["now", "later"].includes(answers.restart)) {
    return out("ask", "blocked", "invalid-answer", "answer-restart");
  }
  const forwarded = Object.fromEntries(setupFields.filter(key => key in options).map(key => [key, options[key]]));
  const restart = answers.restart === "now" && tool.insideMobile !== true;
  const setup = await runSetup({ ...forwarded, operation, restart });
  const result = outcome(setup, answers, tool);
  const now = options.now ?? Date.now;
  let event = setup.event;
  if (result.status === "handover") {
    try {
      event = pause(options.request, now);
    } catch {
      return Object.freeze({ ...result, progress: "failed" });
    }
  }
  const base = event && result.status === "handover"
    ? Object.freeze({ ...result, setup: Object.freeze({ ...setup, event }) })
    : result;
  const shown = report(progress, event, now);
  return shown ? Object.freeze({ ...base, progress: shown }) : base;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const result = await startSetup();
  console.error(JSON.stringify(result));
  process.exitCode = 1;
}
