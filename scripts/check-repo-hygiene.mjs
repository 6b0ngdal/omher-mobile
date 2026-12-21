// Public-repo hygiene gate: checks source files (and optionally commit history since the base import)
// for custom blocked domains/identifiers, real emails, non-synthetic secret tokens, private keys, and agent/editor folders.
// Never prints the offending secret text itself — only `location: violation kind`.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, readdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const DEFAULT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const LICENSE_PATH = "scripts/licenses/dlopen2-0.8.2.LICENSE";
const LICENSE_SHA256 = "39fa265207450e77c62e90c5594a06c085b655d8374c7ced4bf7894b6bd95dd2";
const hasGit = (root) => Boolean(lstatSync(resolve(root, ".git"), { throwIfNoEntry: false }));

// Never fall back on a failed Git command: a broken checkout must fail the gate.
export function listCandidateFiles(root, { workingTree = true } = {}) {
  if (hasGit(root)) {
    const args = ["-C", root, "ls-files", "-z", "--cached"];
    if (workingTree) args.push("--others", "--exclude-standard");
    const raw = execFileSync("git", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
    return [...new Set(raw.split("\0").filter(Boolean))].sort();
  }
  const files = [];
  function walk(prefix) {
    for (const entry of readdirSync(resolve(root, prefix), { withFileTypes: true })) {
      const rel = prefix + entry.name;
      if (entry.isDirectory()) {
        if ([".git", "node_modules", "__pycache__"].includes(entry.name) ||
            ["dist", "release-dist", "src-tauri/target", "src-tauri/gen"].includes(rel)) continue;
        walk(`${rel}/`);
      } else if (entry.isFile()) files.push(rel);
    }
  }
  walk("");
  return files.sort();
}

const BINARY_SUFFIXES = [
  ".png", ".jpg", ".jpeg", ".gif", ".webp", ".ico", ".woff", ".woff2", ".ttf", ".zip", ".gz", ".pdf", ".bin", ".vrm",
];

const FORBIDDEN_PATH_RE = /(?:^|\/)(?:\.claude|\.antigravity|\.codex|\.cursor|\.omh|\.hstack|\.codegraph|\.omo|\.openclaw|\.opencode|\.pi|\.vscode|\.DS_Store|HANDOFF-omher-mobile\.md|release-plan)(?:\/|$)/;

const PEM_KEY_RE = /[-]{5}BEGIN [A-Z0-9 ]*PRIVATE KEY[-]{5}/;
const CF_ACCESS_TEAM_RE = /\b([a-z0-9-]+)\.cloudflareaccess\.com\b/gi;
const ALLOWED_CF_TEAMS = new Set(["team", "myteam", "example", "demo", "evil", "acme"]);

const TLDS =
  "com|org|net|edu|gov|mil|int|info|biz|pro|io|ai|dev|app|co|me|xyz|tech|site|online|cloud|email|page|tv|cc|ws|gg|ly|fm|to" +
  "|us|uk|de|fr|jp|kr|cn|tw|hk|sg|in|au|nz|ca|br|mx|ar|cl|es|it|nl|be|ch|at|se|no|fi|dk|pl|cz|pt|gr|ru|ua|tr|il|za|eu|vn|th|ph|my";
const EMAIL_RE = new RegExp(`(?<![\\w.+%-])([A-Za-z0-9._%+-]+)@((?:[A-Za-z0-9-]+\\.)+)(${TLDS})\\b`, "gi");
const RESERVED_DOMAIN_RE =
  /(^|\.)(example\.(com|org|net)|example\.co\.kr|[a-z0-9-]+\.example|[a-z0-9-]+\.invalid|[a-z0-9-]+\.test|github\.com|gitlab\.com|[a-z0-9-]+\.ghe\.com|users\.noreply\.github\.com|s\.whatsapp\.net|g\.us|app\.devin\.ai|evil\.(com|io))$/i;
const PROTOCOL_LOCAL = new Set(["git", "noreply", "no-reply"]);

const TOKEN_PATTERNS = [
  { kind: "GitHub classic token", re: /\bghp_[A-Za-z0-9]{36}\b/g },
  { kind: "GitHub OAuth/App token", re: /\bgh[ousr]_[A-Za-z0-9]{36}\b/g },
  { kind: "GitHub fine-grained token", re: /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g },
  { kind: "Slack token", re: /\bxox[baprs]-[0-9A-Za-z-]{20,}\b/g },
  { kind: "AWS access key", re: /\bAKIA[0-9A-Z]{16}\b/g },
  { kind: "Google API key", re: /\bAIza[0-9A-Za-z_-]{35}\b/g },
  { kind: "API secret key (sk-*)", re: /\bsk-(?:ant-(?:api|oat)[0-9]{2}-|proj-|live-)?[A-Za-z0-9_-]{20,}\b/g },
];

const SYNTHETIC_TOKEN_RE = /(.)\1{5,}|abcdefghij|1234567890|BOUNDARY|SECRET|LEAKED|FAKE|DEMO|NEVER|EXAMPLE|TEST/i;

const EMAIL_COMMENT_ALLOW = new Map([
  ["src/chat/parts/mentions.ts", new Set(["a" + "@b.com"])],
  ["tests/test_identity_fixture_policy.py", new Set(["x" + "@host.com"])],
]);

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function buildBlocklistRegex(extra = []) {
  const fromEnv = (process.env.OMHER_HYGIENE_BLOCKLIST || "")
    .split(/[,\s]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  const terms = [...new Set([...fromEnv, ...extra.map((s) => String(s).trim()).filter(Boolean)])];
  if (!terms.length) return null;
  return new RegExp(terms.map(escapeRegExp).join("|"), "i");
}

export function isBinaryPath(relPath) {
  const lower = relPath.toLowerCase();
  return BINARY_SUFFIXES.some((ext) => lower.endsWith(ext));
}

export function scanTextLines(relPath, text, { blocklist = [] } = {}) {
  const findings = [];
  if (FORBIDDEN_PATH_RE.test(relPath)) {
    findings.push(`${relPath}:0: forbidden agent/editor or internal path`);
  }
  const isNoticeDoc = relPath === "THIRD_PARTY_NOTICES.md" ||
    (relPath === LICENSE_PATH && createHash("sha256").update(text).digest("hex") === LICENSE_SHA256);
  const blocklistRe = buildBlocklistRegex(blocklist);
  const allowedEmails = EMAIL_COMMENT_ALLOW.get(relPath);
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i += 1) {
    const lineNo = i + 1;
    const line = lines[i];

    if (blocklistRe && blocklistRe.test(line)) {
      findings.push(`${relPath}:${lineNo}: blocked personal domain/identifier`);
    }
    if (PEM_KEY_RE.test(line)) {
      findings.push(`${relPath}:${lineNo}: private key PEM block`);
    }
    CF_ACCESS_TEAM_RE.lastIndex = 0;
    for (const m of line.matchAll(CF_ACCESS_TEAM_RE)) {
      if (!ALLOWED_CF_TEAMS.has(m[1].toLowerCase())) {
        findings.push(`${relPath}:${lineNo}: non-placeholder Cloudflare Access team domain`);
      }
    }
    if (!isNoticeDoc) {
      const normalized = line.replaceAll("%40", "@");
      EMAIL_RE.lastIndex = 0;
      for (const m of normalized.matchAll(EMAIL_RE)) {
        const whole = `${m[1]}@${m[2]}${m[3]}`.toLowerCase();
        const domain = `${m[2]}${m[3]}`.toLowerCase();
        if (allowedEmails?.has(whole)) continue;
        if (!PROTOCOL_LOCAL.has(m[1].toLowerCase()) && !RESERVED_DOMAIN_RE.test(domain)) {
          findings.push(`${relPath}:${lineNo}: non-reserved email address`);
        }
      }
    }
    for (const { kind, re } of TOKEN_PATTERNS) {
      re.lastIndex = 0;
      for (const m of line.matchAll(re)) {
        if (SYNTHETIC_TOKEN_RE.test(m[0])) continue;
        findings.push(`${relPath}:${lineNo}: ${kind}`);
      }
    }
  }
  if (relPath.endsWith(".jsonl") && !isNoticeDoc && !findings.some((f) => f.endsWith("non-reserved email address"))) {
    if (realEmails(streamedText(text)).length) {
      findings.push(`${relPath}:0: non-reserved email address split across streamed chunks`);
    }
  }
  return findings;
}

// A recorded agent run streams text in pieces ("mail demo@corp" then "-internal.com ..."), so an address can sit
// across two lines that each look clean. Rejoin the streamed pieces of a .jsonl file in order.
const STREAM_PIECE_RE = /"(?:partial_json|delta|text|thinking)"\s*:\s*"((?:[^"\\]|\\.)*)"/g;
export function streamedText(text) {
  let out = "";
  for (const m of text.matchAll(STREAM_PIECE_RE)) out += m[1];
  return out.replaceAll("%40", "@");
}

function realEmails(text) {
  EMAIL_RE.lastIndex = 0;
  return [...text.matchAll(EMAIL_RE)].filter(
    (m) => !PROTOCOL_LOCAL.has(m[1].toLowerCase()) && !RESERVED_DOMAIN_RE.test(`${m[2]}${m[3]}`.toLowerCase()),
  );
}

export function scanRepo(root = DEFAULT_ROOT, { history = false, blocklist = [] } = {}) {
  const findings = [];
  const blocklistRe = buildBlocklistRegex(blocklist);
  for (const rel of listCandidateFiles(root)) {
    if (FORBIDDEN_PATH_RE.test(rel)) {
      findings.push(`${rel}:0: forbidden agent/editor or internal path`);
      continue;
    }
    if (isBinaryPath(rel)) continue;
    let text;
    try {
      const file = resolve(root, rel);
      const stat = lstatSync(file);
      if (stat.isSymbolicLink() || (stat.isDirectory() && hasGit(file))) continue;
      if (!stat.isFile()) throw new Error("not a file");
      text = readFileSync(file, "utf8");
    } catch (e) {
      if (e?.code === "ENOENT") continue;
      findings.push(`${rel}:0: unreadable tracked file (${e?.code || "error"})`);
      continue;
    }
    findings.push(...scanTextLines(rel, text, { blocklist }));
  }

  if (history && hasGit(root)) {
    const meta = execFileSync(
      "git",
      ["-C", root, "log", "-z", "--format=%H\t%an\t%ae\t%cn\t%ce\t%B"],
      { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 },
    );
    for (const row of meta.split("\0").filter(Boolean)) {
      const [sha, an, ae, cn, ce, ...msgParts] = row.split("\t");
      const msg = msgParts.join("\t");
      if (blocklistRe) {
        for (const field of [an, ae, cn, ce, msg]) {
          if (blocklistRe.test(field || "")) {
            findings.push(`commit ${sha.slice(0, 8)}: blocked personal domain/identifier in commit metadata`);
            break;
          }
        }
      }
      for (const email of [ae, ce]) {
        if (!email) continue;
        const m = email.match(/^([^@]+)@(.+)$/);
        if (!m) continue;
        if (!PROTOCOL_LOCAL.has(m[1].toLowerCase()) && !RESERVED_DOMAIN_RE.test(m[2].toLowerCase())) {
          findings.push(`commit ${sha.slice(0, 8)}: non-reserved email in commit metadata`);
        }
      }
      for (const f of scanTextLines(`commit:${sha.slice(0, 8)}`, msg, { blocklist })) {
        findings.push(`commit ${sha.slice(0, 8)}: ${f.replace(/^commit:[^:]+:\d+:\s*/, "")} in commit message`);
      }
    }
    const commits = execFileSync("git", ["-C", root, "rev-list", "--reverse", "HEAD"], { encoding: "utf8" })
      .split("\n")
      .filter(Boolean);
    if (commits.length > 1) {
      const diff = execFileSync(
        "git",
        ["-C", root, "log", "--unified=0", "--no-color", "--format=COMMIT:%H", `${commits[0]}..HEAD`, "-p"],
        { encoding: "utf8", maxBuffer: 128 * 1024 * 1024 },
      );
      let currentCommit = "";
      let currentFile = "";
      let lineCounter = 0;
      let oldHeader = false;
      for (const raw of diff.split("\n")) {
        const newHeader = oldHeader && raw.startsWith("+++ b/");
        oldHeader = raw.startsWith("--- a/") || raw === "--- /dev/null";
        if (raw.startsWith("COMMIT:")) { currentCommit = raw.slice(7); continue; }
        if (newHeader) {
          currentFile = raw.slice(6);
          lineCounter = 0;
          // A diff line cannot authenticate the license. Check the entire historical blob instead.
          if (currentFile === LICENSE_PATH) {
            const blob = execFileSync("git", ["-C", root, "show", `${currentCommit}:${LICENSE_PATH}`], { encoding: "utf8" });
            for (const f of scanTextLines(currentFile, blob, { blocklist })) {
              findings.push(`history(${currentCommit.slice(0, 8)}) ${f}`);
            }
            currentFile = "";
            continue;
          }
          if (FORBIDDEN_PATH_RE.test(currentFile)) {
            findings.push(`history(${currentCommit.slice(0, 8)}) ${currentFile}:0: forbidden agent/editor or internal path`);
          }
          continue;
        }
        if (!raw.startsWith("+")) continue;
        if (!currentFile || isBinaryPath(currentFile)) continue;
        lineCounter += 1;
        for (const f of scanTextLines(currentFile, raw.slice(1), { blocklist })) {
          findings.push(`history(${currentCommit.slice(0, 8)}) ${f.replace(/:1:/, `:+${lineCounter}:`)}`);
        }
      }
    }
  }

  return findings;
}

function main(argv) {
  const history = argv.includes("--history");
  const rootArg = argv.find((a) => a.startsWith("--root="))?.slice(7);
  const root = rootArg ? resolve(rootArg) : DEFAULT_ROOT;
  const findings = scanRepo(root, { history });
  if (findings.length) {
    console.error(`repo hygiene check failed (${findings.length} finding(s)):`);
    for (const f of findings) console.error(`  ${f}`);
    return 1;
  }
  const coverage = hasGit(root) ? "including commit history" : "source files only; no Git history available";
  console.log(`repo hygiene check passed (0 findings${history ? `, ${coverage}` : ""})`);
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
