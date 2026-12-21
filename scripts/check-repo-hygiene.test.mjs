import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { scanRepo, scanTextLines } from "./check-repo-hygiene.mjs";

const dirs = [];
afterEach(() => {
  delete process.env.OMHER_HYGIENE_BLOCKLIST;
  while (dirs.length) rmSync(dirs.pop(), { recursive: true, force: true });
});

function makeRepo(files, authorEmail = "123456+fixture-user@users.noreply.github.com") {
  const dir = mkdtempSync(path.join(os.tmpdir(), "omher-hygiene-"));
  dirs.push(dir);
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "fixture-user"], { cwd: dir });
  execFileSync("git", ["config", "user.email", authorEmail], { cwd: dir });
  for (const [rel, body] of Object.entries(files)) {
    const full = path.join(dir, rel);
    mkdirSync(path.dirname(full), { recursive: true });
    writeFileSync(full, body, "utf8");
  }
  execFileSync("git", ["add", "-A"], { cwd: dir });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: dir });
  return dir;
}

describe("check-repo-hygiene", () => {
  it("checks portable exports and nonignored untracked files", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "omher-hygiene-"));
    dirs.push(dir);
    const mail = "demo" + "@corp-internal" + ".com";
    writeFileSync(path.join(dir, "new file"), mail);
    const expected = ["new file:1: non-reserved email address"];
    expect(scanRepo(dir)).toEqual(expected);
    execFileSync("git", ["init", "-q"], { cwd: dir });
    writeFileSync(path.join(dir, ".gitignore"), "local\n");
    writeFileSync(path.join(dir, "local"), mail);
    expect(scanRepo(dir)).toEqual(expected);
    expect(() => scanRepo(dir, { history: true })).toThrow();
  });

  it("limits portable license email relief to exact path and bytes", () => {
    const rel = "scripts/licenses/dlopen2-0.8.2.LICENSE";
    const text = readFileSync(new URL(`../${rel}`, import.meta.url), "utf8");
    expect(scanTextLines(rel, text)).toEqual([]);
    expect(scanTextLines(rel, text + "\n")).toHaveLength(2);
    expect(scanTextLines("scripts/licenses/other.LICENSE", text)).toHaveLength(2);
    expect(scanTextLines(rel, text, { blocklist: ["Copyright"] }).length).toBeGreaterThan(0);
  });

  it("passes on clean files and reserved placeholders", () => {
    const dir = makeRepo({
      "README.md": "Contact owner@example.com or visit https://team.cloudflareaccess.com\n",
      "src/test.ts": `const synthetic = "${"ghp_" + "A".repeat(36)}";\nconst css = "sk-row";\n`,
    });
    expect(scanRepo(dir, { history: true })).toEqual([]);
  });

  it("catches blocked personal domain, real email, token, PEM key, and agent folder leaks without echoing secrets", () => {
    const blocked = "my-private" + "-host";
    const personal = `omher.${blocked}.invalid`;
    const realMail = "alice" + "@" + "corp-internal" + ".com";
    const fakeLiveToken = "ghp_" + "9z8y7x6w5v4u3t2s1r0q9p8o7n6m5l4k3j2i";
    const pem = "-----BEGIN " + "PRIVATE KEY-----\nMIIE...\n";

    const hitsDomain = scanTextLines("docs/a.md", `url: https://${personal}`, { blocklist: [blocked] });
    expect(hitsDomain).toEqual(["docs/a.md:1: blocked personal domain/identifier"]);
    expect(hitsDomain.join("")).not.toContain(personal);

    process.env.OMHER_HYGIENE_BLOCKLIST = blocked;
    const hitsEnv = scanTextLines("docs/b.md", `host=${personal}`);
    expect(hitsEnv).toEqual(["docs/b.md:1: blocked personal domain/identifier"]);
    delete process.env.OMHER_HYGIENE_BLOCKLIST;

    const hitsMail = scanTextLines("docs/a.md", `contact ${realMail}`);
    expect(hitsMail).toEqual(["docs/a.md:1: non-reserved email address"]);
    expect(hitsMail.join("")).not.toContain(realMail);

    const hitsToken = scanTextLines("src/a.ts", `const t = "${fakeLiveToken}";`);
    expect(hitsToken).toEqual(["src/a.ts:1: GitHub classic token"]);
    expect(hitsToken.join("")).not.toContain(fakeLiveToken);

    const hitsPem = scanTextLines("src/key.txt", pem);
    expect(hitsPem).toEqual(["src/key.txt:1: private key PEM block"]);

    const dir = makeRepo({ ".claude/settings.json": "{}\n", ".omo/init-deep.json": "{}\n" });
    expect(scanRepo(dir)).toEqual([
      ".claude/settings.json:0: forbidden agent/editor or internal path",
      ".omo/init-deep.json:0: forbidden agent/editor or internal path",
    ]);
  });

  it("catches an email a recorded stream splits across chunks, which no single line shows", () => {
    // a real agent run streams text in pieces: "mail demo@corp" + "-internal.com today"
    const piece = (k, v) => JSON.stringify({ type: "stream_event", event: { delta: { type: "input_json_delta", [k]: v } } });
    const stream = [piece("partial_json", "mail demo@corp"), piece("partial_json", "-internal.com today")].join("\n");
    const hits = scanTextLines("src-tauri/tests/fixtures/real/x.jsonl", stream);
    expect(hits).toEqual(["src-tauri/tests/fixtures/real/x.jsonl:0: non-reserved email address split across streamed chunks"]);
    expect(hits.join("")).not.toContain("corp-internal");
    // the same pieces anonymized pass, and a line-level hit is not reported twice
    const clean = [piece("delta", "mail demo@example"), piece("delta", ".com today")].join("\n");
    expect(scanTextLines("f/clean.jsonl", clean)).toEqual([]);
    const whole = piece("text", "mail alice" + "@" + "corp-internal" + ".com");
    expect(scanTextLines("f/whole.jsonl", whole)).toEqual(["f/whole.jsonl:1: non-reserved email address"]);
  });

  it("catches personal email in git commit metadata when --history is enabled", () => {
    const dir = makeRepo({ "README.md": "clean\n" }, "someone" + "@" + "real-domain" + ".com");
    const findings = scanRepo(dir, { history: true });
    expect(findings.some((f) => f.includes("non-reserved email in commit metadata"))).toBe(true);
  });

  it("catches OAuth tokens, Google API keys, and leaked emails in commit message bodies", () => {
    const oauthToken = "gho_" + "9z8y7x6w5v4u3t2s1r0q9p8o7n6m5l4k3j2i";
    const googleKey = "AIza" + "SyA9z8y7x6w5v4u3t2s1r0q9p8o7n6m5l4k";
    expect(scanTextLines("src/a.ts", `const a = "${oauthToken}"; const b = "${googleKey}";`)).toEqual([
      "src/a.ts:1: GitHub OAuth/App token",
      "src/a.ts:1: Google API key",
    ]);

    const dir = makeRepo({ "README.md": "clean\n" });
    writeFileSync(path.join(dir, "README.md"), "updated\n", "utf8");
    execFileSync("git", ["add", "README.md"], { cwd: dir });
    execFileSync("git", ["commit", "-q", "-m", "subject\n\ncontact " + "bob" + "@" + "corp-internal" + ".com"], { cwd: dir });
    const findings = scanRepo(dir, { history: true });
    expect(findings.some((f) => f.includes("non-reserved email address in commit message"))).toBe(true);
  });

  it("reports unreadable tracked files instead of failing open", () => {
    const dir = makeRepo({ "src/data.txt": "ok\n" });
    const target = path.join(dir, "src/data.txt");
    rmSync(target);
    mkdirSync(target);
    const findings = scanRepo(dir);
    expect(findings.some((f) => f.includes("src/data.txt:0: unreadable tracked file"))).toBe(true);
  });
});
