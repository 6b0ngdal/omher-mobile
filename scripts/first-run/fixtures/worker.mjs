import { once } from "node:events";
import { createServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const { name, epoch, scratch, evidenceDir, root } = JSON.parse(process.argv[2]);
const reservations = [];
async function releasePorts() {
  await Promise.all(reservations.splice(0).map(server => new Promise(resolve => server.close(resolve))));
}

async function run() {
  if (homedir() !== join(scratch, "HOME") || tmpdir() !== join(scratch, "TMPDIR") ||
    !process.permission?.has("fs.write", scratch) || process.permission.has("fs.write", root) ||
    process.permission.has("fs.read", join(root, "..")) || process.permission.has("child")) {
    return { status: "fail", reason: "isolation-failed" };
  }
  for (let i = 0; i < 2; i++) {
    const server = createServer(socket => socket.destroy());
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    reservations.push(server);
  }
  const ports = Object.freeze(reservations.map(server => server.address().port));
  const [web, mock] = ports;
  process.env.OMHER_PORT = String(web);
  process.env.OMHER_MOCK_PORT = String(mock);
  process.send({ event: "ready", ports });
  const module = await import(pathToFileURL(join(root, "scripts/first-run/cases", `${name}.mjs`)));
  const result = await module.run(Object.freeze({
    root, scratch, evidenceDir, env: Object.freeze({ ...process.env }), mode: "fixture",
    ports, releasePorts, now: () => epoch,
  }));
  if (!Number.isSafeInteger(result?.checks) || result.checks < 1 ||
    !["pass", "fail", "unverified"].includes(result.status)) {
    return { status: "fail", reason: "invalid-result" };
  }
  // Only the built-in baseline has a structured, content-free detail report.
  const summary = { status: result.status, checks: result.checks };
  if (name === "baseline") return { ...summary, baseline: result.baseline, reason: result.reason };
  return summary;
}

try {
  const result = await run();
  await releasePorts();
  process.send({ event: "result", result });
} catch {
  process.send({ event: "result", result: { status: "fail", reason: "case-error" } });
} finally {
  await releasePorts();
  process.disconnect();
}
