import { hostPlan } from "../contract.mjs";

function requireEvidence(ok, reason) {
  if (!ok) throw new Error(reason);
}

// The provider owns a dedicated, empty test folder and a disposable test bot.
// No retry: a lost write acknowledgement is not permission to write again.
export async function probeHost(input, launch) {
  const plan = hostPlan(input);
  if (!plan.route) return plan;
  const host = await launch(plan.route);
  try {
    const who = host.identity;
    requireEvidence(typeof who?.user === "string" && who.user.length > 0 &&
      who.user === who.app && who.user === who.web && who.elevated === false &&
      who.local === true && who.mobileOnly === true && who.route === plan.route, "host-identity");
    const web = await host.connect();
    const bot = host.testBot;
    const { bots } = await web.request("bots.list");
    requireEvidence(bot && bots.some(b => b.name === bot && !b.host), "test-bot");
    const previous = await web.request("thread.list", { bot });
    const { thread, cwd } = await web.request("thread.create", { bot, title: "Mobile probe", cwd: host.folder });
    requireEvidence(typeof thread === "string" && thread && cwd === host.folder &&
      !previous.threads.some(t => t.thread === thread), "test-thread");
    const before = await web.start(host.folder);
    requireEvidence(typeof before.link === "string" && before.link &&
      typeof before.boot === "string" && before.boot && Number.isSafeInteger(before.startedAt) &&
      before.startedAt > 0 && before.cwd === host.folder, "terminal");
    await web.writeMarker(before);
    const file = { bot, path: "marker.txt" };
    const checkFile = async page => {
      const read = await page.request("files.read", file);
      requireEvidence(read.kind === "text" && read.path === file.path && read.text === "731\n" &&
        await host.readMarker() === read.text, "marker");
    };
    await checkFile(web);
    const next = await web.reconnect();
    requireEvidence(next !== web, "web-reconnect");
    const opened = await next.request("thread.open", { bot, thread });
    requireEvidence(opened.thread === thread && opened.cwd === host.folder, "thread-lost");
    const after = await next.attach(before.link);
    requireEvidence(after.link === before.link && after.boot === before.boot &&
      after.startedAt === before.startedAt && after.cwd === before.cwd, "session-replaced");
    requireEvidence(after.output === "731\n", "terminal-output");
    await checkFile(next);
    return { ...plan, checks: 10 };
  } finally {
    await host.close();
  }
}
