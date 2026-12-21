import { expect, test } from "@playwright/test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { arch, cpus, platform, release } from "node:os";
import { resolve } from "node:path";
import { audit, builds, copies, fingerprint, modes, network, original, replay, summarize } from "../scripts/first-run/timing.mjs";
import { rehearsal } from "./timing-copy.mjs";
import { phone } from "./timing-host.mjs";
import { cadence, device, focused, journey, transcript } from "./timing-scenes.mjs";

const dist = new Map([
  ["before", resolve(".omo/before/dist")],
  ["candidate", resolve(".omo/timing-private/dist")],
]);
const output = resolve(".omo/evidence/first-run/1050/linux-x64/local");
const raw = resolve(output, "timing-raw.json");

test.beforeEach(() => {
  expect(process.env.OMHER_MOCK_PORT).toBe("16353");
  mkdirSync(output, { recursive: true });
});

test("built phone: thirty matched visits and interactions per motion mode", async ({ browser }) => {
  const record = {
    before: fingerprint(dist.get("before")), candidate: fingerprint(dist.get("candidate")),
    browser: browser.version(), network, device: {
      os: platform(), arch: arch(), kernel: release(), cpu: cpus()[0]?.model, node: process.version,
      viewport: [390, 844], dpr: 1, simulatedKeyboard: [390, 530],
    }, runs: new Array<{ mode: string, build: string, round: number, hz: number, samples: Record<string, unknown>, errors: number }>(),
  };
  expect(record.before.digest).toBe(original);
  const peers = new Map();
  try {
    for (const build of builds) peers.set(build, await phone(build, dist.get(build)));
    for (const mode of modes) {
      for (let round = 0; round < 33; round++) {
        for (const build of round % 2 ? [...builds].reverse() : builds) {
          const client = await device(browser, mode);
          try {
            const data = await journey(peers.get(build), client);
            record.runs.push({ mode, build, round, ...data, samples: { ...data.samples }, errors: client.errors.length });
            for (const [name, sample] of Object.entries(data.samples)) summarize(name, [sample], mode);
            if (round % 5 === 0 && build === "candidate") console.log("ROUND", mode, round, build, data.hz);
            writeFileSync(raw, JSON.stringify(record));
          } finally {
            await client.context.close();
          }
        }
      }
    }
  } finally {
    for (const peer of peers.values()) await peer.close();
  }
});

test("transcript gestures on the matching builds", async ({ browser }) => {
  const record = JSON.parse(readFileSync(raw, "utf8"));
  expect(record.runs).toHaveLength(132);
  expect(record.browser).toBe(browser.version());
  const peers = new Map();
  try {
    for (const build of builds) {
      expect(fingerprint(dist.get(build))).toEqual(record[build]);
      peers.set(build, await phone(build, dist.get(build)));
    }
    for (const mode of modes) {
      const pages = [];
      const gestures = new Map();
      try {
        for (const build of builds) {
          const client = await device(browser, mode);
          pages.push(client);
          gestures.set(build, await transcript(peers.get(build), client));
        }
        for (const row of record.runs) {
          if (row.mode !== mode) continue;
          row.samples.scroll = await gestures.get(row.build)();
          summarize("scroll", [row.samples.scroll], mode);
          row.errors += pages.reduce((sum, p) => sum + p.errors.length, 0);
        }
        writeFileSync(raw, JSON.stringify(record));
      } finally {
        for (const client of pages) await client.context.close();
      }
    }
  } finally {
    for (const peer of peers.values()) await peer.close();
  }
});

test("the unchanged budget catches an injected 150ms stall", async ({ browser }) => {
  const practice = await rehearsal(browser);
  try {
    const sample = await practice.visit("no-preference", "still", true);
    const result = summarize("still", [sample], "no-preference");
    writeFileSync(resolve(output, "timing-stall.json"), JSON.stringify({ sample, result }));
    expect(result.failures).toContain("stall");
    expect(result.failures).toContain("response");
    expect(sample.first).toBeGreaterThanOrEqual(150);
  } finally {
    await practice.close();
  }
});

test("practice copy independent of media", async ({ browser }) => {
  const record = JSON.parse(readFileSync(raw, "utf8"));
  expect(record.runs).toHaveLength(132);
  expect(record.browser).toBe(browser.version());
  const practice = await rehearsal(browser);
  try {
    for (const row of record.runs) {
      if (row.build !== "candidate") continue;
      const offset = row.round % copies.length;
      for (const scene of [...copies.slice(offset), ...copies.slice(0, offset)]) {
        const value = await practice.visit(row.mode, scene);
        summarize(scene, [value], row.mode);
        row.samples[scene] = value;
      }
      writeFileSync(raw, JSON.stringify(record));
    }
  } finally {
    await practice.close();
  }
});

if (process.env.OMHER_TIMING_CORRECT === "1") {
  test("cadence correction for a duplicate frame timestamp", async ({ browser }) => {
    const record = JSON.parse(readFileSync(raw, "utf8"));
    expect(record.browser).toBe(browser.version());
    const measurements = [];
    for (const row of record.runs) {
      if (!record.runs.some((other: { mode: string; round: number; periods: number[] }) =>
        other.mode === row.mode && other.round === row.round && other.periods.includes(0))) continue;
      const { mode, build, round } = row;
      expect(fingerprint(dist.get(build))).toEqual(record[build]);
      const peer = await phone(build, dist.get(build));
      try {
        const client = await device(browser, mode);
        try {
          await client.page.addInitScript(() => localStorage.setItem("omher.onboarded", "1"));
          await client.page.goto(peer.origin, { waitUntil: "domcontentloaded" });
          await client.page.getByTestId("home-bot-row").first().waitFor();
          measurements.push({ mode, build, round, ...await cadence(client.page) });
          expect(client.errors).toEqual([]);
        } finally {
          await client.context.close();
        }
      } finally {
        await peer.close();
      }
    }
    expect(measurements.length).toBeGreaterThan(0);
    writeFileSync(resolve(output, "timing-cadence.json"), JSON.stringify(measurements));
  });

  test("focused correction for newly actionable controls", async ({ browser }) => {
    const record = JSON.parse(readFileSync(raw, "utf8"));
    expect(record.runs).toHaveLength(132);
    expect(record.browser).toBe(browser.version());
    const correction = { before: record.before, candidate: record.candidate, browser: browser.version(),
      device: record.device, network, runs: new Array<object>() };
    const peers = new Map();
    try {
      for (const build of builds) {
        expect(fingerprint(dist.get(build))).toEqual(record[build]);
        peers.set(build, await phone(build, dist.get(build)));
      }
      for (const { mode, round, build } of record.runs) {
        const client = await device(browser, mode);
        try {
          const samples = await focused(peers.get(build), client, round === 0);
          for (const [name, sample] of Object.entries(samples)) summarize(name, [sample], mode);
          correction.runs.push({ mode, build, round, samples, errors: client.errors.length, guards: round === 0 });
          writeFileSync(resolve(output, "timing-focused.json"), JSON.stringify(correction));
          if (round === 0) console.log("GUARDS", mode, build, "preexisting menu, composer, active bot rejected");
        } finally {
          await client.context.close();
        }
      }
    } finally {
      for (const peer of peers.values()) await peer.close();
    }
  });
}

test("apply unchanged budgets to the complete set", () => {
  const corrected = process.env.OMHER_TIMING_CORRECT === "1";
  const record = JSON.parse(readFileSync(raw, "utf8"));
  const report = corrected ? replay(record, JSON.parse(readFileSync(resolve(output, "timing-focused.json"), "utf8")),
    JSON.parse(readFileSync(resolve(output, "timing-cadence.json"), "utf8"))) : audit(record);
  writeFileSync(resolve(output, corrected ? "timing-final-report.json" : "timing-report.json"), JSON.stringify(report, null, 2));
  if ("reason" in report) throw new Error(report.reason);
  expect(report.fixture).toBe("valid");
  expect(report.budget, JSON.stringify([report.failures, report.regressions])).toBe("pass");
});
