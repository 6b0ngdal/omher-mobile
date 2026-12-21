import fs from "node:fs";
import { join } from "node:path";
import { sha256 } from "../fixtures/matrix.mjs";

const languages = ["ko", "en", "ja", "zh"];
const systems = ["windows", "mac", "linux"];
const devices = ["pc", "phone"];
const phones = ["iphone", "android"];
const surfaces = ["repository", "start"];
const media = ["still", "motion"];
const choice = values => value => values.includes(value);
const flag = value => typeof value === "boolean";
const count = value => Number.isSafeInteger(value) && value >= 0;
const token = value => typeof value === "string" && /^[a-f0-9]{32}$/.test(value);
const exact = (row, fields) => row !== null && typeof row === "object" &&
  Object.getPrototypeOf(row) === Object.prototype && Reflect.ownKeys(row).length === Object.keys(fields).length &&
  Object.entries(fields).every(([key, valid]) => {
    const field = Object.getOwnPropertyDescriptor(row, key);
    return field?.enumerable && "value" in field && valid(field.value);
  });
function rows(value) {
  if (!Array.isArray(value) || Reflect.ownKeys(value).length !== value.length + 1) return false;
  for (let i = 0; i < value.length; i++) {
    const field = Object.getOwnPropertyDescriptor(value, i);
    if (!field?.enumerable || !("value" in field)) return false;
  }
  return true;
}

// Pin the independently checked task-21 manifest, not an observation label or a version number.
const manifestPin = "21385a62db64e41c1b639a1f5812b12aa55ebc8abdf49ebd7a3a1eea10a04c80";
const archive = "omher-mobile-1.0.0-linux-x86_64.tar.gz";
const approved = digest => typeof digest === "string" && /^[a-f0-9]{64}$/.test(digest) &&
  sha256(`${digest}  ${archive}\n`) === manifestPin;

const common = {
  token, language: choice(languages), consent: flag, preexposed: flag, pilot: flag,
  leading: flag, help: count, storeSearch: flag,
};
const impression = {
  ...common, device: choice(devices), surface: choice(surfaces), medium: choice(media),
  firstVisit: flag, priorInstallTrial: flag, versionsSeen: count, exposureMs: count,
  sequence: choice(["hide-purpose-start-redisplay"]),
  purpose: choice(["check-pc-work-on-phone", "direct-pc-work-from-phone", "miss"]),
  start: choice(["address-to-pc-ai", "request-to-pc-ai", "miss"]),
  handoff: choice(["to-pc", "miss", "not-applicable"]), spontaneous: flag, disputed: flag,
  foundPower: flag, foundConnectionApp: flag, foundWithoutTool: flag,
};
const installation = {
  ...common, pcNovice: flag, system: choice(systems), phone: choice(phones), existing: flag,
  difficulty: choice(["none", "copy", "qr", "both"]), prompts: count,
  firstActionMs: count, installWaitMs: count, authenticationMs: count,
  stuck: choice(["none", "start", "copy", "paste", "setup", "cost", "login", "handoff",
    "phone", "menu", "reply", "return"]),
  wrongTaps: count, paymentWorry: flag, otherQuestions: count,
  whichApp: count, whereToPaste: count, whyBlocked: count,
  quit: flag, menuAbandoned: flag, wrongShare: flag, duplicateInstall: flag, harm: flag,
  qr: choice(["scanned", "unreadable-used-address", "blocked"]),
  login: choice(["normal", "cancelled-resumed-next-day", "blocked"]),
  requestDelivered: flag, pcReady: flag, phoneConnected: flag, greetingSent: flag,
  freshReply: flag, nextDayReopened: flag,
};

function firstLook(group) {
  const issues = new Set();
  for (const device of devices) {
    const subset = group.filter(r => r.device === device);
    if (subset.length < 6 || media.some(m => !subset.some(r => r.medium === m))) issues.add("device-media");
  }
  if (surfaces.some(s => group.filter(r => r.surface === s).length < 6)) issues.add("surface");
  for (const r of group) {
    if (!r.firstVisit || r.priorInstallTrial || r.versionsSeen !== 1) issues.add("prior-exposure");
    if (r.exposureMs !== 5000) issues.add("exposure");
    if (!r.spontaneous) issues.add("prompted");
    if (r.device === "pc" ? r.handoff !== "not-applicable" : r.handoff === "not-applicable") {
      issues.add("handoff-record");
    }
    if (!r.disputed && [r.purpose, r.start, r.handoff].includes("miss")) issues.add("meaning");
  }
  return issues;
}

function unassisted(group) {
  const issues = new Set();
  if (systems.some(s => group.filter(r => r.system === s).length < 4)) issues.add("system");
  if (phones.some(p => group.filter(r => r.phone === p).length < 6)) issues.add("phone");
  if (group.filter(r => r.existing).length < 4) issues.add("existing");
  if (group.filter(r => r.difficulty !== "none").length < 2) issues.add("difficulty");
  if (!group.some(r => r.qr === "unreadable-used-address")) issues.add("qr-recovery");
  if (!group.some(r => r.login === "cancelled-resumed-next-day")) issues.add("login-recovery");
  for (const r of group) {
    if (!r.pcNovice || r.prompts !== 1) issues.add("task-protocol");
    if (!r.firstActionMs || r.firstActionMs > 30_000) issues.add("first-action");
    if (r.whichApp || r.whereToPaste || r.whyBlocked) issues.add("redesign");
    if (r.quit || r.menuAbandoned || r.wrongShare || r.duplicateInstall || r.harm) issues.add("incident");
    if (!r.requestDelivered || !r.pcReady || !r.phoneConnected || !r.greetingSent || !r.freshReply ||
        !r.nextDayReopened || r.qr === "blocked" || r.login === "blocked") issues.add("incomplete");
  }
  return issues;
}

function grade(group, fields, evaluate) {
  if (!group.length) return { result: "unverified", issues: ["empty"] };
  if (!group.every(row => exact(row, fields))) return { result: "fail", issues: ["invalid-record"] };
  const issues = evaluate(group);
  if (group.length < 12) issues.add("size");
  if (languages.some(lang => group.filter(r => r.language === lang).length < 2)) issues.add("language");
  for (const r of group) {
    if (!r.consent || r.preexposed || r.pilot) issues.add("ineligible");
    if (r.leading || r.help) issues.add("assisted");
    if (r.storeSearch) issues.add("store");
  }
  const result = issues.size ? "fail" : group.some(r => r.disputed) ? "unverified" : "meets-rules";
  if (group.some(r => r.disputed)) issues.add("disputed");
  return { result, issues: [...issues] };
}

// Offline rubric only. Even a complete, self-described observation cannot attest to a real session.
export function assessObservations(batch) {
  const live = { impression: "unverified", installation: "unverified" };
  const reject = issue => ({ live, impression: { result: "fail", issues: [issue] },
    installation: { result: "fail", issues: [issue] } });
  if (!exact(batch, { candidate: approved, source: choice(["synthetic", "observation"]),
    impression: rows, installation: rows })) return reject("invalid-batch");
  const binding = { candidate: value => value === batch.candidate, source: value => value === batch.source };
  const seen = new Set();
  for (const row of [...batch.impression, ...batch.installation]) {
    const id = row && Object.getOwnPropertyDescriptor(row, "token")?.value;
    if (!token(id)) return reject("invalid-token");
    if (seen.has(id)) return reject("duplicate");
    seen.add(id);
  }
  return {
    live, source: batch.source,
    impression: grade(batch.impression, { ...binding, ...impression }, firstLook),
    installation: grade(batch.installation, { ...binding, ...installation }, unassisted),
  };
}

function candidateDigest(root) {
  const dir = join(root, ".omo", "linux-candidate");
  if (fs.realpathSync(dir) !== dir) return null;
  const list = join(dir, "SHA256SUMS.txt");
  const file = join(dir, archive);
  for (const path of [list, file]) {
    const stat = fs.lstatSync(path);
    if (!stat.isFile() || stat.nlink !== 1) return null;
  }
  const manifest = fs.readFileSync(list);
  if (sha256(manifest) !== manifestPin) return null;
  const digest = sha256(fs.readFileSync(file));
  return manifest.equals(Buffer.from(`${digest}  ${archive}\n`)) ? digest : null;
}

export function syntheticStudy(candidate) {
  const source = "synthetic";
  const participant = i => ({
    candidate, source, token: sha256(`novice-fixture-${i}`).slice(0, 32),
    language: languages[i % 4], consent: true, preexposed: false, pilot: false,
    leading: false, help: 0, storeSearch: false,
  });
  return {
    candidate, source,
    impression: Array.from({ length: 12 }, (_, i) => ({
      ...participant(i), device: devices[i % 2], medium: media[Math.floor(i / 2) % 2],
      surface: i < 6 ? "repository" : "start",
      firstVisit: true, priorInstallTrial: false, versionsSeen: 1, exposureMs: 5000,
      sequence: "hide-purpose-start-redisplay", purpose: "check-pc-work-on-phone",
      start: "request-to-pc-ai", handoff: i % 2 ? "to-pc" : "not-applicable",
      spontaneous: true, disputed: false, foundPower: true, foundConnectionApp: true, foundWithoutTool: true,
    })),
    installation: Array.from({ length: 12 }, (_, i) => ({
      ...participant(i + 12), pcNovice: true, system: systems[i % 3], phone: phones[i % 2],
      existing: i < 4, difficulty: ["qr", "copy"][i] ?? "none", prompts: 1,
      firstActionMs: 30_000, installWaitMs: 95_000, authenticationMs: 41_000,
      stuck: "none", wrongTaps: 0, paymentWorry: false, otherQuestions: 0,
      whichApp: 0, whereToPaste: 0, whyBlocked: 0, quit: false, menuAbandoned: false,
      wrongShare: false, duplicateInstall: false, harm: false,
      qr: i === 0 ? "unreadable-used-address" : "scanned",
      login: i === 1 ? "cancelled-resumed-next-day" : "normal",
      requestDelivered: true, pcReady: true, phoneConnected: true, greetingSent: true,
      freshReply: true, nextDayReopened: true,
    })),
  };
}

export function run({ root, mode }) {
  if (mode !== "fixture") return { status: "unverified", checks: 1 };
  let candidate;
  try {
    candidate = candidateDigest(root);
  } catch (error) {
    if (error.code === "ENOENT") return { status: "unverified", checks: 1 };
    throw error;
  }
  if (!candidate) return { status: "fail", checks: 1 };
  const sample = syntheticStudy(candidate);
  const result = assessObservations(sample);
  const checks = [result.impression.result === "meets-rules", result.installation.result === "meets-rules",
    result.live.impression === "unverified", result.live.installation === "unverified"];
  const controls = [
    ["impression", "duplicate", b => { b.impression[1].token = b.impression[0].token; }],
    ["installation", "duplicate", b => { b.installation[0].token = b.impression[0].token; }],
    ["impression", "invalid-record", b => { delete b.impression[0].start; }],
    ["impression", "exposure", b => { b.impression[0].exposureMs++; }],
    ["impression", "assisted", b => { b.impression[0].leading = true; }],
    ["impression", "prior-exposure", b => { b.impression[0].priorInstallTrial = true; }],
    ["impression", "ineligible", b => { b.impression[0].preexposed = true; }],
    ["installation", "ineligible", b => { b.installation[0].consent = false; }],
    ["installation", "assisted", b => { b.installation[0].help = 1; }],
    ["installation", "first-action", b => { b.installation[0].firstActionMs++; }],
    ["installation", "invalid-record", b => { b.installation[0].candidate = sha256("other"); }],
    ["impression", "empty", b => { b.impression = []; }],
    ["installation", "empty", b => { b.installation = []; }],
  ];
  for (const [group, issue, change] of controls) {
    const altered = structuredClone(sample);
    change(altered);
    const outcome = assessObservations(altered)[group];
    checks.push(outcome.result === (issue === "empty" ? "unverified" : "fail") && outcome.issues.includes(issue));
  }
  return { status: checks.every(Boolean) ? "pass" : "fail", checks: checks.length + 1, ...result };
}
