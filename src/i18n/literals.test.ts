// Guard: no hard-coded UI prose in a component. Every .tsx under src is parsed and these must be empty of prose:
// JSX text, the UI attributes (title, placeholder, aria-label, alt, label, hint, tip), strings rendered as JSX
// children (either side of a ternary or ||), and `label`/`title`/`hint`/`placeholder`/`text` properties. A
// string a person reads goes through t() with a key in all four dictionaries. ALLOWED holds what stays as written
// in every language: brand, product and command names, key names, sample code.
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const SRC = join(__dirname, "..");

const ALLOWED = new Set([
  // brand and product names
  "omher",
  "Bongdal Pocket",
  // the Hermes colour set's wordmark at the top of the sidebar (sidebar/Sidebar.tsx)
  "Oh-My-Hermes",
  "OMH",
  "Hermes",
  "oh-my-hermes",
  // commands and sample code shown as code
  "/skill",
  "/plan",
  "$skill",
  "$plan",
  "dag ulw",
  "/v1/responses",
  "ssh-copy-id",
  "user@host",
  // protocol names
  "SSH",
  // key names
  "Ctrl+J",
  "Ctrl+.",
  "Esc",
  "Tab",
  "Ctrl",
]);

// Command fragments, keyboard chords, product names and units obtained by following a local reference.
// Keep them tied to their component so the same words elsewhere still need a translation.
const FIXED: Record<string, readonly string[]> = {
  "addbot/NewBot.tsx": ["hermes profile alias", "hermes profile list", "omh update", "hermes profile create"],
  "apps/AppsPage.tsx": ["hermes -p mcp install", "hermes -p mcp login"],
  "bots/DeleteBot.tsx": ["profiles", "hermes -p default profile delete -y"],
  "chat/connect/ConnectBlock.tsx": ["hermes -p auth add", "hermes auth add"],
  "chat/parts/Attach.tsx": ["Ctrl+"],
  "runs/RunsTab.tsx": ["Ctrl+Shift+G"],
  "sessions/SessionPlans.tsx": ["Ctrl+Shift+G"],
  "sessions/SplitView.tsx": ["Ctrl+Shift+Enter", "Ctrl+Alt+=", "Ctrl+Shift+W"],
  "sessions/term/find-bar.tsx": ["Aa"],
  "settings/UsagePage.tsx": ["· OpenCodex"],
  "settings/providers/ProvidersPage.tsx": ["hermes auth add <provider>"],
  "sidebar/TelemetryPopover.tsx": ["GB"],
};

const UI_ATTRS = new Set(["title", "placeholder", "aria-label", "alt", "label", "hint", "tip", "aria-description"]);
const UI_PROPS = new Set(["label", "title", "hint", "placeholder", "text", "tip", "body", "desc", "description", "note", "sub", "empty"]);

/** Prose: a word of two or more letters that is not an i18n key, CSS, a test id or a path. */
const prose = (raw: string): boolean => {
  const s = raw.trim().replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
  if (!/(?:[A-Za-z]{2,}|[\p{Script=Han}\p{Script=Hangul}\p{Script=Hiragana}\p{Script=Katakana}])/u.test(s) || ALLOWED.has(s)) return false;
  if (/^[a-z][\w-]*(\.[\w-]+)+$/.test(s)) return false; // an i18n key ("set.general")
  if (/var\(--|\d+px\b/.test(s)) return false; // CSS
  return true;
};

function files(dir: string, out: string[] = []): string[] {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) files(p, out);
    else if (p.endsWith(".tsx") && !p.endsWith(".test.tsx")) out.push(p);
  }
  return out;
}

/** Trace only values that can reach the displayed string. Resolve local constants and simple helpers
 *  against their lexical declarations, without following imports, object methods or translation calls. */
function literalReader(sf: ts.SourceFile, checker: ts.TypeChecker) {
  function rendered(e: ts.Expression, out: string[], seen = new Set<ts.Node>()): void {
    if (seen.has(e)) return;
    seen.add(e);
    const read = (part: ts.Expression) => rendered(part, out, seen);
    if (ts.isStringLiteral(e) || ts.isNoSubstitutionTemplateLiteral(e)) out.push(e.text);
    else if (ts.isTemplateExpression(e)) {
      out.push([e.head.text, ...e.templateSpans.map((s) => s.literal.text)].join(" "));
      for (const span of e.templateSpans) read(span.expression);
    } else if (ts.isParenthesizedExpression(e) || ts.isAsExpression(e) || ts.isSatisfiesExpression(e)) read(e.expression);
    else if (ts.isConditionalExpression(e)) {
      read(e.whenTrue);
      read(e.whenFalse);
    } else if (ts.isBinaryExpression(e)) {
      const op = e.operatorToken.kind;
      if (op === ts.SyntaxKind.BarBarToken || op === ts.SyntaxKind.QuestionQuestionToken || op === ts.SyntaxKind.PlusToken) {
        read(e.left);
        read(e.right);
      } else if (op === ts.SyntaxKind.AmpersandAmpersandToken) read(e.right);
    } else if (ts.isIdentifier(e) || (ts.isCallExpression(e) && ts.isIdentifier(e.expression))) {
      const decl = checker.getSymbolAtLocation(ts.isIdentifier(e) ? e : e.expression)?.valueDeclaration;
      if (!decl || decl.getSourceFile() !== sf) return;
      const init = ts.isVariableDeclaration(decl) && (decl.parent.flags & ts.NodeFlags.Const) ? decl.initializer : undefined;
      if (ts.isIdentifier(e)) {
        if (init) read(init);
        return;
      }
      const fn = init ?? decl;
      if (!(ts.isFunctionDeclaration(fn) || ts.isArrowFunction(fn) || ts.isFunctionExpression(fn)) || !fn.body) return;
      if (!ts.isBlock(fn.body)) return read(fn.body);
      const returns = (n: ts.Node) => {
        if (ts.isReturnStatement(n) && n.expression) read(n.expression);
        else if (!ts.isFunctionLike(n)) ts.forEachChild(n, returns);
      };
      returns(fn.body);
    }
  }
  return rendered;
}

/** `file:line text` for every hard-coded UI literal in `source`. */
export function hardCoded(name: string, source: string): string[] {
  return scan([[name, source]]);
}

function scan(inputs: [string, string][]): string[] {
  const sources = new Map(inputs.map(([name, text]) => {
    const file = name.replaceAll("\\", "/");
    return [file, ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)];
  }));
  const options = { noResolve: true, noLib: true, types: [] };
  const host = ts.createCompilerHost(options);
  host.getSourceFile = (name) => sources.get(name);
  const checker = ts.createProgram([...sources.keys()], options, host).getTypeChecker();
  return [...sources.values()].flatMap((file) => scanFile(file, checker));
}

function scanFile(sf: ts.SourceFile, checker: ts.TypeChecker): string[] {
  const name = sf.fileName;
  const rendered = literalReader(sf, checker);
  const hits: string[] = [];
  const hit = (node: ts.Node, text: string) => {
    const normalized = text.trim().replace(/\s+/g, " ");
    if (!prose(text) || FIXED[name]?.includes(normalized)) return;
    const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
    hits.push(`${name}:${line} ${JSON.stringify(normalized)}`);
  };
  const visit = (node: ts.Node): void => {
    if (ts.isJsxText(node)) hit(node, node.text);
    else if (ts.isJsxAttribute(node) && UI_ATTRS.has(node.name.getText(sf)) && node.initializer) {
      const lits: string[] = [];
      if (ts.isStringLiteral(node.initializer)) lits.push(node.initializer.text);
      else if (ts.isJsxExpression(node.initializer) && node.initializer.expression) rendered(node.initializer.expression, lits);
      lits.forEach((l) => hit(node, l));
    } else if (ts.isJsxExpression(node) && node.expression && (ts.isJsxElement(node.parent) || ts.isJsxFragment(node.parent))) {
      const lits: string[] = [];
      rendered(node.expression, lits);
      lits.forEach((l) => hit(node, l));
    } else if (ts.isPropertyAssignment(node) && UI_PROPS.has(node.name.getText(sf).replace(/["']/g, ""))) {
      const lits: string[] = [];
      rendered(node.initializer, lits);
      lits.forEach((l) => hit(node, l));
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return hits;
}

describe("no hard-coded UI prose", () => {
  it("finds a literal in each place a person reads one", () => {
    const src = [
      "const A = [{ label: 'Deny' }];",
      "export const X = ({ on }: { on: boolean }) => (",
      "  <div title=\"Open chat\" aria-label={`Close ${'x'}`}>",
      "    Settings",
      "    {on ? 'Working' : t('bot.offline')}",
      "    <code>/plan</code> <b>omher</b> {t('set.general')}",
      "  </div>",
      ");",
    ].join("\n");
    expect(hardCoded("x.tsx", src).map((h) => h.split(" ").slice(1).join(" "))).toEqual([
      '"Deny"',
      '"Open chat"',
      '"Close"',
      '"Settings"',
      '"Working"',
    ]);
  });

  it("finds CJK text, interpolated clauses, constants and local return values, respecting lexical scope", () => {
    const src = [
      "const trouble = '연결 끊김';",
      "const label = () => '再次发送';",
      "function status() { return online ? '接続しました' : t('net.off'); }",
      "const safe = (trouble: string) => <span>{trouble}</span>;",
      "const art = () => art();",
      "const pane = <p>{trouble}{label()}{status()}{`${on ? '멈춤' : t('ok')}`}{art()}</p>;",
    ].join("\n");
    expect(hardCoded("C.tsx", src).map((hit) => hit.slice(hit.indexOf(" ")))).toEqual([
      ' "연결 끊김"', ' "再次发送"', ' "接続しました"', ' "멈춤"',
    ]);
  });

  // Resolution is file-local. Keep the same per-test timeout as the rest of the suite.
  const inputs = files(SRC).sort();
  const batches: string[][] = [];
  for (let i = 0; i < inputs.length; i += 20) batches.push(inputs.slice(i, i + 20));

  it("covers every component exactly once", () => {
    expect(inputs.length).toBeGreaterThan(0);
    expect(batches.flat()).toEqual(inputs);
  });

  for (const batch of batches) {
    it(`leaves no UI literals in ${relative(SRC, batch[0])} through ${relative(SRC, batch[batch.length - 1])}`, () => {
      const hits = scan(batch.map((f) => [relative(SRC, f), readFileSync(f, "utf8")]));
      expect(hits).toEqual([]);
    });
  }
});
