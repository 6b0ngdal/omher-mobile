import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { makeFakeBundle, runInstaller, installArgs, profileHome, scratch } from "./installerFixture.mjs";

const newArgs = ["--user", "alice", "https://next.example.org", "access.example.org", "aud-new"];

function install(bundle, extraEnv) {
  const serviceState = scratch("omher-mock-service-");
  const first = runInstaller(bundle, installArgs, { SERVICE_STATE: serviceState, ...extraEnv });
  expect(first.res.status, first.res.stderr).toBe(0);
  return {
    ...first,
    serviceState,
    env: path.join(first.etcDir, "remote.env"),
    rerun: (args, changes) => runInstaller(bundle, args, {
      OMHER_INSTALL_DEST: first.dest,
      OMHER_INSTALL_ETC: first.etcDir,
      OMHER_INSTALL_SYSTEMD: first.systemdDir,
      SERVICE_STATE: serviceState,
      ...changes,
    }),
  };
}

function installedFiles({ dest, etcDir, systemdDir }) {
  const result = {};
  for (const root of [dest, etcDir, systemdDir]) {
    if (!fs.existsSync(root)) continue;
    for (const name of fs.readdirSync(root, { recursive: true })) {
      const file = path.join(root, name);
      const stat = fs.lstatSync(file);
      if (stat.isFile()) result[file] = [stat.mode & 0o777, createHash("sha256").update(fs.readFileSync(file)).digest("hex")];
    }
  }
  return result;
}

describe.runIf(process.platform === "linux")("remote installer file ownership and recovery", () => {
  it.each(["active", "stopped"])("requires --allow-restart for a managed upgrade even when %s", (state) => {
    const bundle = makeFakeBundle();
    const first = install(bundle);
    if (state === "stopped") {
      for (const name of fs.readdirSync(first.serviceState)) fs.unlinkSync(path.join(first.serviceState, name));
    }
    const before = installedFiles(first);
    fs.writeFileSync(path.join(bundle, "dist/index.html"), "new index");
    const { res, sysLog } = first.rerun(newArgs);
    expect(res.status).toBe(2);
    expect(res.stderr).toContain("--allow-restart");
    expect(fs.existsSync(sysLog)).toBe(false);
    expect(installedFiles(first)).toEqual(before);
    const approved = first.rerun(["--allow-restart", ...newArgs]);
    expect(approved.res.status, approved.res.stderr).toBe(0);
    expect(fs.readFileSync(path.join(first.dest, "dist/index.html"), "utf8")).toBe("new index");
    expect(fs.readFileSync(approved.sysLog, "utf8")).toContain("restart omher-remote-web.service\nrestart omher-remote-app.service");
  });

  // README: a regular account unpacks the archive, then runs the installer with sudo. The unpacked files belong to
  // that account, yet the installed copies must belong to the installer (root), or its own check refuses them.
  it.runIf(process.geteuid?.() === 0)("installs an archive unpacked by another account, as root's own files", () => {
    const bundle = makeFakeBundle();
    for (const name of fs.readdirSync(bundle, { recursive: true })) fs.lchownSync(path.join(bundle, name), 65534, 65534);
    fs.lchownSync(bundle, 65534, 65534);
    const first = install(bundle);
    for (const file of Object.keys(installedFiles(first))) expect(fs.lstatSync(file).uid, file).toBe(0);
    const again = first.rerun(["--allow-restart", ...newArgs]);
    expect(again.res.status, again.res.stderr).toBe(0);
  });

  it("keeps the license and notices available after the unpacked release is removed", () => {
    const bundle = makeFakeBundle();
    const first = install(bundle);
    for (const file of ["LICENSE", "THIRD_PARTY_NOTICES.md"]) {
      const source = path.join(bundle, file);
      const expected = fs.readFileSync(source);
      fs.unlinkSync(source);
      expect(fs.readFileSync(path.join(first.dest, file))).toEqual(expected);
    }
  });

  it("requires consent before staging an upgrade payload", () => {
    const bundle = makeFakeBundle();
    const first = install(bundle);
    const before = installedFiles(first);
    fs.unlinkSync(path.join(bundle, "remote/pwa/apple-touch-icon.png"));
    const { res, sysLog } = first.rerun(newArgs);
    expect(res.status).toBe(2);
    expect(res.stderr).toContain("--allow-restart");
    expect(fs.existsSync(sysLog)).toBe(false);
    expect(installedFiles(first)).toEqual(before);
  });

  it("rejects --allow-restart with --uninstall", () => {
    const first = install(makeFakeBundle());
    const before = installedFiles(first);
    const { res, sysLog } = first.rerun(["--uninstall", "--allow-restart"]);
    expect(res.status).toBe(2);
    expect(res.stderr).toMatch(/--uninstall.*--allow-restart/);
    expect(fs.existsSync(sysLog)).toBe(false);
    expect(installedFiles(first)).toEqual(before);
  });

  it.each([
    ["upgrade", ["--allow-restart", ...newArgs]],
    ["uninstall", ["--uninstall"]],
    ["uninstall without service directories", ["--uninstall"], true],
  ])("leaves an unrelated destination alone on %s", (_, args, incomplete) => {
    const dest = scratch("omher-unrelated-");
    const file = path.join(dest, "keep.txt");
    fs.writeFileSync(file, "private");
    const { res, sysLog } = runInstaller(makeFakeBundle(), args, {
      OMHER_INSTALL_DEST: dest,
      ...(!incomplete && {
        OMHER_INSTALL_ETC: scratch("omher-etc-"),
        OMHER_INSTALL_SYSTEMD: scratch("omher-units-"),
      }),
    });
    expect(fs.readdirSync(dest)).toEqual(["keep.txt"]);
    expect(res.stderr).toContain(incomplete ? "Incomplete installation" : "refusing to replace an unknown installation");
    expect(fs.readFileSync(file, "utf8")).toBe("private");
    expect(res.status).toBe(2);
    expect(fs.existsSync(sysLog)).toBe(false);
  });

  it.each(["config", "units", "source"])("refuses a destination overlapping the %s", (where) => {
    const bundle = makeFakeBundle();
    const dest = where === "source" ? bundle : path.join(scratch("omher-overlap-"), "dest");
    const { res, sysLog } = runInstaller(bundle, installArgs, {
      OMHER_INSTALL_DEST: dest,
      ...(where === "config" ? { OMHER_INSTALL_ETC: path.join(dest, "etc") } : {}),
      ...(where === "units" ? { OMHER_INSTALL_SYSTEMD: path.join(dest, "systemd") } : {}),
    });
    expect(res.status).toBe(2);
    expect(fs.existsSync(sysLog)).toBe(false);
  });

  it.each(["upgrade", "uninstall"])("keeps local files inside dist on %s", (action) => {
    const first = install(makeFakeBundle());
    const file = path.join(first.dest, "dist/notes.txt");
    fs.writeFileSync(file, "private");
    const { res, sysLog } = first.rerun(action === "upgrade" ? ["--allow-restart", ...newArgs] : ["--uninstall"]);
    expect(res.stderr).toContain("Installed files or paths changed");
    expect(fs.existsSync(file)).toBe(true);
    expect(fs.readFileSync(file, "utf8")).toBe("private");
    expect(res.status).toBe(2);
    expect(fs.existsSync(sysLog)).toBe(false);
  });

  it.each(["dest", "config", "unit", "dist"])("refuses a symlink at %s before activation", (location) => {
    const bundle = makeFakeBundle();
    const parent = scratch("omher-link-");
    const outside = path.join(parent, "outside");
    const link = path.join(parent, "alias");
    const env = {};
    if (location === "dest") {
      fs.mkdirSync(outside);
      fs.symlinkSync(outside, link);
      env.OMHER_INSTALL_DEST = path.join(link, "dest");
    } else {
      fs.writeFileSync(outside, "private");
      if (location === "unit") {
        env.OMHER_INSTALL_SYSTEMD = parent;
        fs.symlinkSync(outside, path.join(parent, "omher-remote-web.service"));
      } else if (location === "config") {
        env.OMHER_INSTALL_ETC = parent;
        fs.symlinkSync(outside, path.join(parent, "remote.env"));
      } else {
        fs.symlinkSync(outside, path.join(bundle, "dist/link"));
      }
    }
    const { res, sysLog } = runInstaller(bundle, installArgs, env);
    if (location === "dest") expect(fs.readdirSync(outside)).toEqual([]);
    else expect(fs.readFileSync(outside, "utf8")).toBe("private");
    expect(res.status).toBe(2);
    expect(fs.existsSync(sysLog)).toBe(false);
  });

  it.each(["payload", "daemon-reload", "restart omher-remote-web.service", "restart omher-remote-app.service"])(
    "keeps the previous release, units and tokens when upgrade fails at %s", (phase) => {
      const bundle = makeFakeBundle();
      const first = install(bundle);
      const before = installedFiles(first);
      fs.writeFileSync(path.join(bundle, "dist/index.html"), "new index");
      fs.writeFileSync(path.join(bundle, "bin/bongdal-pocket"), "#!/bin/sh\nexit 1\n");
      if (phase === "payload") fs.unlinkSync(path.join(bundle, "remote/pwa/apple-touch-icon.png"));
      const { res, sysLog } = first.rerun(["--allow-restart", ...newArgs], { FAIL_ONCE: phase, OMHER_WEB_PORT: "9876" });
      expect(res.status).not.toBe(0);
      if (phase === "payload") expect(res.stderr).toContain("apple-touch-icon.png");
      else {
        expect(fs.existsSync(sysLog + ".failed")).toBe(true);
        expect(res.stderr).toContain("Restoring previous files");
      }
      expect(installedFiles(first)).toEqual(before);
      for (const service of ["omher-remote-web.service", "omher-remote-app.service"]) {
        expect(fs.readFileSync(path.join(first.serviceState, service + ".active"), "utf8")).toContain(installArgs[2]);
        expect(fs.existsSync(path.join(first.serviceState, service + ".enabled"))).toBe(true);
      }
    },
  );

  it("keeps the installed files if stopping services fails", () => {
    const first = install(makeFakeBundle());
    const before = installedFiles(first);
    const { res } = first.rerun(["--uninstall"], { FAIL_ONCE: "disable --now omher-remote-app.service omher-remote-web.service" });
    expect(res.status).not.toBe(0);
    expect(installedFiles(first)).toEqual(before);
  });

  it("keeps the previous config and units readable until their replacements are ready", () => {
    const first = install(makeFakeBundle());
    const { res } = first.rerun(["--allow-restart", ...newArgs], { REQUIRE_LIVE_FILES: "1" });
    expect(res.status, res.stderr).toBe(0);
  });

  it("keeps backups and does not start mixed releases if the original unit cannot be restored", () => {
    const first = install(makeFakeBundle());
    const app = "omher-remote-app.service";
    const original = fs.readFileSync(path.join(first.systemdDir, app));
    const { res } = first.rerun(["--allow-restart", ...newArgs], { FAIL_ONCE: "restart " + app, FAIL_RESTORE: "1" });
    expect(res.status).not.toBe(0);
    expect(res.stderr).toMatch(/rollback incomplete/i);
    expect(fs.readdirSync(first.serviceState)).toEqual([]);
    const backup = fs.readdirSync(first.systemdDir).find(name => name.startsWith(".omher-install."));
    expect(res.stderr).toContain(backup);
    expect(fs.readFileSync(path.join(first.systemdDir, backup, "old." + app))).toEqual(original);
  });

  it.each(["payload", "config"])("does not discard a concurrent edit to the %s during upgrade", (where) => {
    const first = install(makeFakeBundle());
    const file = where === "payload" ? path.join(first.dest, "dist/notes.txt") : first.env;
    const { res } = first.rerun(["--allow-restart", ...newArgs], { EDIT_DURING_UPGRADE: file });
    expect(res.status).not.toBe(0);
    expect(fs.readFileSync(file, "utf8") === "changed\n").toBe(true);
  });

  it("removes fresh files and stops the web service if the first app start fails", () => {
    const state = scratch("omher-mock-service-");
    const attempt = runInstaller(makeFakeBundle(), installArgs, {
      SERVICE_STATE: state,
      FAIL_ONCE: "restart omher-remote-app.service",
    });
    expect(attempt.res.status).not.toBe(0);
    expect(fs.readdirSync(state)).toEqual([]);
    expect(installedFiles(attempt)).toEqual({});
  });

  it("restores the original active and enabled services if the new app exits during startup", () => {
    const first = install(makeFakeBundle());
    const app = "omher-remote-app.service";
    fs.unlinkSync(path.join(first.serviceState, app + ".enabled"));
    fs.unlinkSync(path.join(first.serviceState, app + ".active"));
    const before = installedFiles(first);
    const { res, sysLog } = first.rerun(["--allow-restart", ...newArgs], { EXIT_AFTER_START: app });
    expect(res.status).not.toBe(0);
    expect(fs.existsSync(sysLog + ".exited")).toBe(true);
    expect(installedFiles(first)).toEqual(before);
    expect(fs.readdirSync(first.serviceState).sort()).toEqual(["omher-remote-web.service.active", "omher-remote-web.service.enabled"]);
  });

  it("reports incomplete rollback if the restored app exits after its first active check", () => {
    const first = install(makeFakeBundle());
    const before = installedFiles(first);
    const app = "omher-remote-app.service";
    const { res } = first.rerun(["--allow-restart", ...newArgs], {
      FAIL_ONCE: `restart ${app}`, EXIT_AFTER_CHECK: app, OMHER_INSTALL_SETTLE: "1",
    });
    expect(res.status).not.toBe(0);
    expect(fs.existsSync(path.join(first.serviceState, app + ".active"))).toBe(false);
    expect(installedFiles(first)).toMatchObject(before);
    expect(res.stderr).toContain("Rollback incomplete");
    const backup = fs.readdirSync(first.systemdDir).find(name => name.startsWith(".omher-install."));
    expect(backup).toBeDefined();
    expect(res.stderr).toContain(backup);
  });

  it.each(["failed", "empty", "nonzero"])("restores the original release when the restart count check is %s", (mode) => {
    const first = install(makeFakeBundle());
    const before = installedFiles(first);
    const app = "omher-remote-app.service";
    const { res, sysLog } = first.rerun(["--allow-restart", ...newArgs], {
      OMHER_INSTALL_SETTLE: "1",
      FAIL_ONCE: mode === "failed" ? `show -p NRestarts --value ${app}` : "",
      APP_RESTART_COUNT: mode === "nonzero" ? "1" : mode === "empty" ? "" : "0",
    });
    expect(fs.readFileSync(sysLog, "utf8")).toContain(`show -p NRestarts --value ${app}`);
    expect(res.status).not.toBe(0);
    expect(installedFiles(first)).toEqual(before);
  });

  it("keeps the existing service account when an upgrade is attempted by another sudo user", () => {
    const first = install(makeFakeBundle());
    const before = installedFiles(first);
    const { res, sysLog } = first.rerun(["--allow-restart", ...newArgs.slice(2)], { SUDO_USER: "bob" });
    expect(res.status).not.toBe(0);
    expect(res.stderr).toContain("--user alice");
    expect(fs.existsSync(sysLog)).toBe(false);
    expect(installedFiles(first)).toEqual(before);
    const retry = first.rerun(["--allow-restart", ...newArgs], { SUDO_USER: "bob" });
    expect(retry.res.status, retry.res.stderr).toBe(0);
    expect(fs.readFileSync(path.join(first.systemdDir, "omher-remote-app.service"), "utf8")).toContain("User=alice\n");
  });

  it("restores the original release if the new app starts, then exits a moment later", () => {
    const first = install(makeFakeBundle());
    const before = installedFiles(first);
    const app = "omher-remote-app.service";
    const { res, sysLog, sleepLog } = first.rerun(["--allow-restart", ...newArgs], { EXIT_AFTER_CHECK: app, OMHER_INSTALL_SETTLE: "2" });
    expect(res.status).not.toBe(0);
    expect(res.stderr).toContain(app + " stopped");
    expect(fs.readFileSync(sleepLog, "utf8")).toBe("1\n1\n1\n");
    expect(res.stderr).not.toContain("Rollback incomplete");
    expect(fs.existsSync(sysLog + ".exited")).toBe(true);
    expect(installedFiles(first)).toEqual(before);
    expect(fs.readdirSync(first.serviceState).sort()).toEqual([app + ".active", app + ".enabled", "omher-remote-web.service.active", "omher-remote-web.service.enabled"]);
  });

  it.each(["remote/phone.js", "omher-remote-app.service"])("leaves a locally edited %s in place on removal", (file) => {
    const first = install(makeFakeBundle());
    const edited = path.join(file.endsWith(".service") ? first.systemdDir : first.dest, file);
    fs.appendFileSync(edited, "local edit\n");
    const before = installedFiles(first);
    const { res, sysLog } = first.rerun(["--uninstall"]);
    expect(res.status).toBe(2);
    expect(fs.existsSync(sysLog)).toBe(false);
    expect(installedFiles(first)).toEqual(before);
  });

  it("treats a repeated removal as a no-op and keeps the original token pair", () => {
    const first = install(makeFakeBundle());
    const before = fs.readFileSync(first.env);
    expect(first.rerun(["--uninstall"]).res.status).toBe(0);
    const removed = first.rerun(["--uninstall"]);
    expect(removed.res.status).toBe(0);
    expect(fs.existsSync(removed.sysLog)).toBe(false);
    expect(fs.readFileSync(first.env).equals(before)).toBe(true);
  });

  it("migrates the former bin/omher layout and keeps an untracked legacy copy private", () => {
    const root = scratch("omher-legacy-");
    const dest = path.join(root, "legacy");
    const systemd = path.join(root, "systemd");
    const etc = path.join(root, "etc");
    const env = path.join(etc, "remote.env");
    fs.mkdirSync(etc, { mode: 0o700 });
    fs.mkdirSync(systemd);
    fs.cpSync(makeFakeBundle(), dest, { recursive: true });
    fs.renameSync(path.join(dest, "bin/bongdal-pocket"), path.join(dest, "bin/omher"));
    fs.writeFileSync(path.join(dest, "package.json"), JSON.stringify({ private: true, version: "0.9.0" }));
    fs.writeFileSync(path.join(dest, "dist/notes.txt"), "local");
    fs.writeFileSync(env, "OMHER_PHONE_TOKEN=old-phone\nOMHER_HOST_TOKEN=old-host\n", { mode: 0o600 });
    for (const [service, description, file] of [
      ["web", "OMHER Mobile remote web server (page, relay and bridge for phones)", "remote/server.mjs"],
      ["app", "OMHER Mobile in remote web mode (the app whose page runs on phones)", "bin/omher"],
    ]) {
      fs.writeFileSync(path.join(systemd, `omher-remote-${service}.service`),
        `[Unit]\nDescription=${description}\n[Service]\nEnvironmentFile=${env}\nExecStart="/bin/sh" "${dest}/${file}"\n`);
    }
    const bundle = makeFakeBundle();
    const paths = {
      OMHER_INSTALL_DEST: dest, OMHER_INSTALL_ETC: etc, OMHER_INSTALL_SYSTEMD: systemd,
    };
    const before = installedFiles({ dest, etcDir: etc, systemdDir: systemd });
    const denied = runInstaller(bundle, newArgs, paths);
    expect(denied.res.status).toBe(2);
    expect(denied.res.stderr).toContain("--allow-restart");
    expect(fs.existsSync(denied.sysLog)).toBe(false);
    expect(installedFiles(denied)).toEqual(before);
    expect(fs.readdirSync(root).sort()).toEqual(["etc", "legacy", "systemd"]);
    const { res } = runInstaller(bundle, ["--allow-restart", ...newArgs], paths);
    expect(res.status, res.stderr).toBe(0);
    expect(fs.existsSync(path.join(dest, "bin/omher"))).toBe(false);
    expect(fs.existsSync(path.join(dest, "bin/bongdal-pocket"))).toBe(true);
    expect(fs.readFileSync(env, "utf8")).toContain("OMHER_PHONE_TOKEN=old-phone\nOMHER_HOST_TOKEN=old-host\n");
    const [backup] = fs.readdirSync(root).filter(name => name.startsWith(".omher-install."));
    expect(res.stderr).toContain(backup);
    expect(fs.statSync(path.join(root, backup)).mode & 0o777).toBe(0o700);
    expect(fs.readFileSync(path.join(root, backup, "old.tree/dist/notes.txt"), "utf8")).toBe("local");
  });
});

describe.runIf(process.platform === "linux")("Linux service readiness", () => {
  const web = "omher-remote-web.service";
  const app = "omher-remote-app.service";
  function rejected(res) {
    expect(res.error).toBeUndefined();
    expect(res.signal).toBeNull();
    expect(res.status).toBeGreaterThan(0);
    expect(res.stdout).not.toContain("installed as user");
  }

  it.runIf(process.arch === "x64").each([
    ["foreign", 183], ["native", 62],
  ])("ignores a host architecture override for a %s release", (kind, machine) => {
    const bundle = makeFakeBundle();
    // Inert ELF identification only. No process in this fixture executes it.
    const header = Buffer.alloc(20);
    header.writeUInt32BE(0x7f454c46);
    header[4] = 2;
    header[5] = 1;
    header.writeUInt16LE(3, 16);
    header.writeUInt16LE(machine, 18);
    fs.writeFileSync(path.join(bundle, "bin/bongdal-pocket"), header);
    const attempt = runInstaller(bundle, installArgs, { OMHER_HOST_ARCH: "arm64" });
    if (kind === "foreign") {
      rejected(attempt.res);
      expect(attempt.res.stderr).toContain("architecture does not match this Linux x64 host");
      expect(fs.existsSync(attempt.sysLog)).toBe(false);
      expect(installedFiles(attempt)).toEqual({});
    } else {
      expect(attempt.res.status, attempt.res.stderr).toBe(0);
      expect(fs.readFileSync(path.join(attempt.dest, "bin/bongdal-pocket"))).toEqual(header);
    }
  });

  it.each([
    ["no systemctl", { NO_SYSTEMCTL: "1" }],
    ["unreachable manager", { SYSTEMD_STATE: "" }],
    ["offline manager", { SYSTEMD_STATE: "offline" }],
    ["failed query with stale state", { SYSTEMD_STATE: "running", SYSTEMD_STATUS: "1" }],
    ["boot still in progress", { SYSTEMD_STATE: "starting" }],
  ])("rejects %s before profile provisioning or publication", (_, env) => {
    const home = profileHome();
    fs.writeFileSync(path.join(home, ".local/bin/python"), `#!/bin/sh
echo "$PROFILE_PHASE" >> "$HOME/phases"
[ "$PROFILE_PHASE" = check ]
`, { mode: 0o755 });
    const attempt = runInstaller(makeFakeBundle(), installArgs, { TEST_HOME: home, ...env });
    rejected(attempt.res);
    expect(attempt.res.stderr).toContain("systemd service manager");
    expect(fs.existsSync(path.join(home, ".hermes/profiles"))).toBe(false);
    if (!env.NO_SYSTEMCTL) expect(fs.readFileSync(path.join(home, "phases"), "utf8")).toBe("check\n");
    expect(installedFiles(attempt)).toEqual({});
    if (fs.existsSync(attempt.sysLog)) expect(fs.readFileSync(attempt.sysLog, "utf8")).toBe("is-system-running\n");
  });

  it("leaves a working pair untouched when the manager goes offline", () => {
    const first = install(makeFakeBundle());
    const before = installedFiles(first);
    const { res, sysLog } = first.rerun(["--allow-restart", ...newArgs], { SYSTEMD_STATE: "offline" });
    rejected(res);
    expect(fs.readFileSync(sysLog, "utf8")).toBe("is-system-running\n");
    expect(installedFiles(first)).toEqual(before);
  });

  it.each([
    ["inconsistent Linux account", { ACCOUNT_UID: "1001" }, "Linux user ID mismatch"],
    ["unconfirmed app auto-start", { FAIL_ONCE: `is-enabled --quiet ${app}` }, "not enabled"],
    ["invalid observation interval", { OMHER_INSTALL_SETTLE: "-1" }, "observation interval"],
    ["missing app process", { UNIT_PID_TARGET: app }, "MainPID"],
    ["empty result", { UNIT_RESULT_TARGET: web, UNIT_RESULT_OVERRIDE: "" }, "failure result"],
    ["app and web share one PID", { UNIT_PID_TARGET: app, UNIT_MAIN_PID_OVERRIDE: "4241" }, "distinct"],
    ["another listener", { WEB_LISTENER: "other" }, "not listening"],
    ["public listener", { WEB_LISTENER: "public" }, "not listening"],
    ["address suffix", { WEB_LISTENER: "suffix" }, "not listening"],
  ])("never reports success for %s on a clean host", (_, changes, reason) => {
    const state = scratch("omher-mock-service-");
    const attempt = runInstaller(makeFakeBundle(), installArgs, { SERVICE_STATE: state, ...changes });
    rejected(attempt.res);
    expect(attempt.res.stderr).toContain(reason);
    expect(installedFiles(attempt)).toEqual({});
    expect(fs.readdirSync(state)).toEqual([]);
  });

  it.each([
    ["wrong web owner", { OWNER_TARGET: web }, "not running as alice"],
    ["wrong app owner", { OWNER_TARGET: app }, "not running as alice"],
    ["missing owner", { OWNER_TARGET: web, OWNER_UID: "" }, "not running as alice"],
    ["dead app", { UNIT_SUBSTATE_TARGET: app }, "not running"],
    ["failed web unit", { UNIT_RESULT_TARGET: web }, "failure result"],
    ["changed app process", { UNIT_PID_CHANGE_TARGET: app }, "stopped"],
    ["app exit during socket wait", { EXIT_AFTER_CHECK: app, WEB_LISTEN_AFTER: "1" }, "stopped"],
  ])("recovers both old services on the old port after %s", (_, changes, reason) => {
    const first = install(makeFakeBundle(), { OMHER_WEB_PORT: "18021" });
    const before = installedFiles(first);
    const { res, sysLog } = first.rerun(["--allow-restart", ...newArgs], {
      OMHER_WEB_PORT: "18022", ...changes,
    });
    rejected(res);
    expect(res.stderr).toContain(reason);
    expect(res.stderr).not.toContain("Rollback incomplete");
    expect(installedFiles(first)).toEqual(before);
    expect(fs.readFileSync(sysLog + ".listen", "utf8").trim().split("\n").at(-1)).toBe("ss -Hltnp sport = :18021");
    for (const unit of [web, app]) {
      expect(fs.existsSync(path.join(first.serviceState, `${unit}.enabled`))).toBe(true);
      expect(fs.readFileSync(path.join(first.serviceState, `${unit}.active`), "utf8"))
        .toBe(`OMHER_WEB_ORIGIN=${installArgs[2]}\n`);
    }
  });

  it("retains backups when the restored web process cannot listen", () => {
    const first = install(makeFakeBundle());
    const { res, sleepLog } = first.rerun(["--allow-restart", ...newArgs], {
      FAIL_ONCE: `restart ${app}`, WEB_LISTENER: "none",
    });
    rejected(res);
    expect(res.stderr).toContain("Rollback incomplete");
    expect(res.stderr).toContain("not listening");
    expect(fs.readFileSync(sleepLog, "utf8")).toBe("1\n".repeat(14));
    expect(fs.readdirSync(first.systemdDir).some(file => file.startsWith(".omher-install."))).toBe(true);
  });

  it("waits all 15 default observations, then rechecks both units after a late bind", () => {
    const { res, sleepLog, sysLog } = runInstaller(makeFakeBundle(), installArgs, {
      OMHER_INSTALL_SETTLE: "", SYSTEMD_STATE: "degraded", WEB_LISTEN_AFTER: "2",
    });
    expect(res.status, res.stderr).toBe(0);
    expect(fs.readFileSync(sleepLog, "utf8")).toBe("1\n".repeat(17));
    for (const unit of [web, app]) {
      expect(fs.readFileSync(sysLog, "utf8").split("\n").filter(line => line === `show -p NRestarts --value ${unit}`))
        .toHaveLength(15);
    }
  });
});

describe.runIf(process.platform === "linux")("remote installer credentials and input", () => {
  it("rejects uid zero even when the requested account is not named root", () => {
    const { res, sysLog } = runInstaller(makeFakeBundle(), ["--user", "zero", ...installArgs.slice(2)]);
    expect(res.status).toBe(2);
    expect(fs.existsSync(sysLog)).toBe(false);
  });

  it("preserves the token pair and extra settings but refreshes origin, port and Access on every run", () => {
    const first = install(makeFakeBundle(), { OMHER_WEB_PORT: "9000" });
    const settings = () => Object.fromEntries(fs.readFileSync(first.env, "utf8").trim().split("\n").map(line => line.split("=")));
    const old = settings();
    expect(old.OMHER_WEB_PORT).toBe("9000");
    for (const token of [old.OMHER_PHONE_TOKEN, old.OMHER_HOST_TOKEN]) {
      expect(/^[0-9a-f]{64}$/.test(token)).toBe(true);
      expect((first.res.stderr + first.res.stdout).includes(token)).toBe(false);
    }
    expect(old.OMHER_PHONE_TOKEN === old.OMHER_HOST_TOKEN).toBe(false);
    fs.appendFileSync(first.env, "OMHER_UPDATE_FEED=https://updates.example.org/feed\n");
    const { res } = first.rerun(["--allow-restart", ...newArgs]);
    expect(res.status, res.stderr).toBe(0);
    const updated = settings();
    expect(updated.OMHER_PHONE_TOKEN === old.OMHER_PHONE_TOKEN).toBe(true);
    expect(updated.OMHER_HOST_TOKEN === old.OMHER_HOST_TOKEN).toBe(true);
    expect(updated.OMHER_WEB_PORT).toBe("8797");
    expect(updated.OMHER_WEB_ORIGIN).toBe(newArgs[2]);
    expect(updated.OMHER_ACCESS_TEAM).toBe(newArgs[3]);
    expect(updated.OMHER_ACCESS_AUD).toBe(newArgs[4]);
    expect(updated.OMHER_UPDATE_FEED).toBe("https://updates.example.org/feed");
    expect(fs.statSync(first.env).mode & 0o777).toBe(0o600);
  });

  it.each([
    ["invalid origin port", "https://a.example:65536"],
    ["noncanonical origin", "https://a.example:443"],
    ["invalid host", "https://:8443"],
    ["overflow", installArgs[2], { OMHER_WEB_PORT: "9999999999999999999999999" }],
    ["team domain", installArgs[2], {}, "-invalid.example"],
  ])("rejects %s before writing files", (_, origin, env, team) => {
    const { res, dest, sysLog } = runInstaller(makeFakeBundle(), [installArgs[0], installArgs[1], origin, team ?? installArgs[3], installArgs[4]], env);
    expect(res.status).toBe(2);
    expect(fs.existsSync(dest)).toBe(false);
    expect(fs.existsSync(sysLog)).toBe(false);
  });

  it.each([
    ["disabled Access", body => body + "OMHER_ACCESS=off\n"],
    ["line continuation", body => body + "OMHER_UPDATE_FEED=\\\n"],
    ["empty token", body => body.replace(/OMHER_PHONE_TOKEN=.+/, "OMHER_PHONE_TOKEN=")],
    ["missing token", body => body.replace(/OMHER_HOST_TOKEN=.+/, "")],
    ["duplicate token", body => body + "OMHER_HOST_TOKEN=ambiguous\n"],
    ["shared token", body => body.replace(/_TOKEN=.+/g, "_TOKEN=" + "a".repeat(64))],
  ])("preserves the current files when remote.env contains a problem (%s)", (_, change) => {
    const first = install(makeFakeBundle());
    const old = fs.readFileSync(first.env, "utf8");
    fs.writeFileSync(first.env, change(old));
    const before = installedFiles(first);
    const { res, sysLog } = first.rerun(["--allow-restart", ...newArgs]);
    expect(res.status).toBe(2);
    expect(res.stderr).toContain("remote.env");
    expect(installedFiles(first)).toEqual(before);
    expect(fs.existsSync(sysLog)).toBe(false);
    const token = old.match(/OMHER_PHONE_TOKEN=(.+)/)[1];
    expect((res.stderr + res.stdout).includes(token)).toBe(false);
  });
});

describe.runIf(process.platform === "linux")("remote/install-service.sh security and layout model", () => {
  it("refuses implicit root install when SUDO_USER is unset and --as-root is not passed", () => {
    const bundle = makeFakeBundle("bundle");
    const { res, systemdDir } = runInstaller(bundle, ["https://omher.example.org", "team.cloudflareaccess.com", "aud-123"]);
    expect(res.status).toBe(2);
    expect(res.stderr).toMatch(/refusing to install as root/i);
    expect(fs.existsSync(path.join(systemdDir, "omher-remote-web.service"))).toBe(false);
  });

  it("refuses --user root unless --as-root is explicitly supplied", () => {
    const bundle = makeFakeBundle("bundle");
    const { res } = runInstaller(bundle, ["--user", "root", "https://omher.example.org", "team.cloudflareaccess.com", "aud-123"]);
    expect(res.status).toBe(2);
    expect(res.stderr).toMatch(/without explicit --as-root/i);
  });

  it("orders app startup after web without propagating web-only restarts", () => {
    const { systemdDir } = install(makeFakeBundle("bundle"));
    const app = fs.readFileSync(path.join(systemdDir, "omher-remote-app.service"), "utf8");
    const unit = app.match(/^\[Unit\]\n([^[]*)/m)?.[1];
    expect(unit).toMatch(/^After=omher-remote-web\.service$/m);
    expect(unit).toMatch(/^Wants=omher-remote-web\.service$/m);
    expect(unit).not.toMatch(/^\s*(Requires|BindsTo|PartOf)\s*=.*omher-remote-web\.service/m);
  });

  it("defaults to SUDO_USER, resolves group/home dynamically, and installs from a release bundle", () => {
    const bundle = makeFakeBundle("bundle");
    const { res, dest, etcDir, systemdDir, sysLog, home } = runInstaller(
      bundle,
      ["https://omher.example.org", "team.cloudflareaccess.com", "aud-123"],
      { SUDO_USER: "alice" },
    );
    expect(res.status, res.stderr).toBe(0);
    const webUnit = fs.readFileSync(path.join(systemdDir, "omher-remote-web.service"), "utf8");
    const appUnit = fs.readFileSync(path.join(systemdDir, "omher-remote-app.service"), "utf8");
    expect(webUnit).toContain("User=alice\n");
    expect(webUnit).toContain("Group=alicegrp\n");
    expect(appUnit).toContain("User=alice\n");
    expect(appUnit).toContain("Group=alicegrp\n");
    expect(appUnit).toContain(`WorkingDirectory=${home}\n`);
    // systemd keeps quotes in single-path settings and then refuses the unit as "path is not absolute"
    for (const unit of [webUnit, appUnit]) {
      expect(unit).not.toMatch(/^(EnvironmentFile|WorkingDirectory)="/m);
      expect(unit).toMatch(/^EnvironmentFile=\//m);
    }
    expect(appUnit).toContain(`Environment="HOME=${home}"\n`);
    // root's home must not leak into alice's unit; the test's own temp dirs may sit under /root on a root host
    expect(appUnit.split(os.tmpdir()).join("<tmp>")).not.toContain("/root");
    expect(fs.existsSync(path.join(dest, "bin/bongdal-pocket"))).toBe(true);
    expect(fs.existsSync(path.join(dest, "bin/omher"))).toBe(false);
    expect(fs.existsSync(path.join(dest, "lib/bongdal-pocket/bridge/omher_bridge.py"))).toBe(true);
    expect(fs.statSync(etcDir).mode & 0o777).toBe(0o700);
    expect(fs.statSync(path.join(etcDir, "remote.env")).mode & 0o777).toBe(0o600);
    const envBody = fs.readFileSync(path.join(etcDir, "remote.env"), "utf8");
    for (const setting of ["OMHER_WEB_ORIGIN=https://omher.example.org", "OMHER_PHONE_TOKEN=", "OMHER_HOST_TOKEN="]) {
      expect(envBody.includes(setting), setting).toBe(true);
    }
    expect(fs.readFileSync(sysLog, "utf8")).toContain("restart omher-remote-app.service");
  });

  it("allows explicit --as-root and supports source checkout layout plus token preservation on reinstall", () => {
    const checkout = makeFakeBundle("checkout");
    const { res, dest, etcDir, systemdDir } = runInstaller(checkout, [
      "--as-root",
      "https://omher.example.org",
      "team.cloudflareaccess.com",
      "aud-123",
    ]);
    expect(res.status, res.stderr).toBe(0);
    const envPath = path.join(etcDir, "remote.env");
    const firstTokens = fs.readFileSync(envPath, "utf8").split("\n").filter((l) => l.includes("_TOKEN="));
    expect(firstTokens.length).toBe(2);
    expect(fs.readFileSync(path.join(systemdDir, "omher-remote-app.service"), "utf8")).toContain("User=root\n");

    // Reinstall with new origin keeps the existing tokens intact.
    const reinstall = runInstaller(
      checkout,
      ["--as-root", "--allow-restart", "https://next.example.org", "team.cloudflareaccess.com", "aud-456"],
      { OMHER_INSTALL_DEST: dest, OMHER_INSTALL_ETC: etcDir, OMHER_INSTALL_SYSTEMD: systemdDir },
    );
    expect(reinstall.res.status, reinstall.res.stderr).toBe(0);
    expect(fs.readFileSync(reinstall.sysLog, "utf8")).toContain(
      "restart omher-remote-web.service\nrestart omher-remote-app.service",
    );
    const nextEnv = fs.readFileSync(envPath, "utf8");
    for (const tokenLine of firstTokens) expect(nextEnv.includes(tokenLine)).toBe(true);
    expect(nextEnv.includes("OMHER_WEB_ORIGIN=https://next.example.org")).toBe(true);
  });

  it("supports --uninstall while keeping remote.env", () => {
    const bundle = makeFakeBundle("bundle");
    const first = runInstaller(bundle, ["https://omher.example.org", "team.cloudflareaccess.com", "aud-123"], { SUDO_USER: "alice" });
    expect(first.res.status, first.res.stderr).toBe(0);
    const rm = runInstaller(bundle, ["--uninstall"], {
      OMHER_INSTALL_DEST: first.dest,
      OMHER_INSTALL_ETC: first.etcDir,
      OMHER_INSTALL_SYSTEMD: first.systemdDir,
    });
    expect(rm.res.status, rm.res.stderr).toBe(0);
    expect(fs.existsSync(first.dest)).toBe(false);
    expect(fs.existsSync(path.join(first.systemdDir, "omher-remote-web.service"))).toBe(false);
    expect(fs.existsSync(path.join(first.etcDir, "remote.env"))).toBe(true);
  });

  it.each([
    ["a newline", "https://a.example\nOMHER_PHONE_TOKEN=evil", "team.cloudflareaccess.com"],
    ["a backslash", "https://a.example\\", "team.cloudflareaccess.com"],
    ["a path in the team domain", "https://a.example", "team.example/bad"],
    ["a single-label team", "https://a.example", "localhost"],
  ])("rejects %s", (_, origin, team) => {
    const { res } = runInstaller(makeFakeBundle(), [origin, team, "aud-1"], { SUDO_USER: "alice" });
    expect(res.status).toBe(2);
  });

  it.each(["/", "/opt", "//etc", "/etc/."])("refuses unsafe destination %s before removal", (unsafe) => {
    // The extra operand prevents removal even if path validation regresses.
    const { res, sysLog } = runInstaller(makeFakeBundle(), ["--uninstall", "invalid"], { OMHER_INSTALL_DEST: unsafe });
    expect(res.status, unsafe).toBe(2);
    expect(res.stderr).toMatch(/unsafe install destination|normalized absolute path/);
    expect(fs.existsSync(sysLog)).toBe(false);
  });

  it.each(["omher%h", "omher'evil"])("refuses %s in the install destination", (dir) => {
    const { res } = runInstaller(makeFakeBundle(), ["https://a.example", "team.cloudflareaccess.com", "aud-1"], {
      SUDO_USER: "alice",
      OMHER_INSTALL_DEST: path.join(scratch("omher-unsafe-"), dir),
    });
    expect(res.status).toBe(2);
  });

  it("rejects a traversal in productName", () => {
    const bundle = makeFakeBundle();
    fs.writeFileSync(path.join(bundle, "package.json"), JSON.stringify({ name: "bongdal-pocket", version: "1.0.0", productName: "../../escape" }));
    const { res } = runInstaller(bundle, ["https://a.example", "team.cloudflareaccess.com", "aud-1"], { SUDO_USER: "alice" });
    expect(res.status).toBe(2);
  });

  it.each(["https://a.example/", "https://a.example/omher", "https://a.example?x=1", "https://a.example#x", "https://u@a.example"])(
    "refuses %s because the browser's Origin header never matches it", (origin) => {
      const { res, systemdDir } = runInstaller(makeFakeBundle(), [origin, "team.cloudflareaccess.com", "aud-1"], { SUDO_USER: "alice" });
      expect(res.status, origin).toBe(2);
      expect(res.stderr).toMatch(/no path or trailing slash/);
      expect(fs.existsSync(path.join(systemdDir, "omher-remote-web.service"))).toBe(false);
    },
  );

  it("accepts a canonical origin with an explicit non-default port", () => {
    const { res } = runInstaller(makeFakeBundle(), ["https://a.example:8443", "team.cloudflareaccess.com", "aud-1"], { SUDO_USER: "alice" });
    expect(res.status, res.stderr).toBe(0);
  });

  it("handles spaces in install destination safely via positional sh args in systemd units", () => {
    const bundle = makeFakeBundle("bundle");
    const spaced = path.join(scratch("omher-space-"), "opt omher remote");
    const { res, systemdDir } = runInstaller(bundle, ["https://a.example", "team.cloudflareaccess.com", "aud-1"], {
      SUDO_USER: "alice",
      OMHER_INSTALL_DEST: spaced,
    });
    expect(res.status, res.stderr).toBe(0);
    const appUnit = fs.readFileSync(path.join(systemdDir, "omher-remote-app.service"), "utf8");
    expect(appUnit).toContain(`"${spaced}/bin/bongdal-pocket"`);
    expect(appUnit).toContain('exec "$1" -- "$2"');
  });

  // BOUNDARY rule 89: the server's app (and so its bridge) reads the logins' live usage; the web server never needs it
  it("turns the live usage read on in the app unit only", () => {
    const bundle = makeFakeBundle("bundle");
    const { res, systemdDir } = runInstaller(bundle, ["https://a.example", "team.cloudflareaccess.com", "aud-1"], { SUDO_USER: "alice" });
    expect(res.status, res.stderr).toBe(0);
    const appUnit = fs.readFileSync(path.join(systemdDir, "omher-remote-app.service"), "utf8");
    const webUnit = fs.readFileSync(path.join(systemdDir, "omher-remote-web.service"), "utf8");
    expect(appUnit).toMatch(/^Environment=OMHER_USAGE_ONLINE=1$/m);
    expect(webUnit).not.toContain("OMHER_USAGE_ONLINE");
  });
});

describe.runIf(process.platform === "linux")("remote installer Bun OMH path and interrupted rerun", () => {
  function bunHome({ withProfile = true } = {}) {
    const home = scratch("omher-bun-home-");
    const write = (rel, body, mode) => {
      const target = path.join(home, rel);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, body, mode ? { mode } : undefined);
      return target;
    };
    write(".hermes/hermes-agent/venv/bin/python", "#!/bin/sh\nexec /usr/bin/python3 -B -\n", 0o755);
    write(".hermes/plugins/omh/plugin.py", "# plugin\n");
    write(".hermes/config.yaml", "model: bun-default\n");
    const entry = write(".bun/install/global/node_modules/oh-my-hermes/bin/omh.js", "#!/usr/bin/env node\n", 0o755);
    const wheelSha = "a".repeat(64);
    write(
      ".bun/install/global/node_modules/oh-my-hermes/package.json",
      JSON.stringify({
        name: "oh-my-hermes",
        version: "6.0.0",
        omhDistribution: { wheelSha256: wheelSha, cacheTreeSha256: "b".repeat(64), wheel: "vendor/oh_my_hermes-6.0.0-py3-none-any.whl" },
      }) + "\n",
    );
    fs.mkdirSync(path.join(home, ".bun/bin"), { recursive: true });
    fs.symlinkSync("../install/global/node_modules/oh-my-hermes/bin/omh.js", path.join(home, ".bun/bin/omh"));
    const site = `.cache/oh-my-hermes/npm/6.0.0-${wheelSha}/site`;
    write(`${site}/omh/paths.py`, "from pathlib import Path\ndef default_omh_home():\n    return Path.home() / '.omh'\n");
    write(`${site}/omh/skin_pack.py`, "RUNTIME_OWN = 'own'\ndef effective_runtime(home):\n    return RUNTIME_OWN\n");
    write(
      `${site}/omh/tui/own_runtime.py`,
      "def preflight_tui_home(root):\n    return 'platforms:' in (root / 'config.yaml').read_text()\n" +
      "def build_tui_home(omh, root):\n    target = root / 'profiles' / 'omh-tui'\n    target.mkdir(parents=True, exist_ok=True)\n" +
      "    (target / 'config.yaml').write_bytes((root / 'config.yaml').read_bytes())\n    (target / 'omh-tui-home.json').write_text('{}')\n",
    );
    if (withProfile) {
      write(".hermes/profiles/omh-tui/config.yaml", "model: bun-custom-profile\n");
      write(".hermes/profiles/omh-tui/omh-tui-home.json", "{\"kept\":true}\n");
    }
    expect(fs.existsSync(entry)).toBe(true);
    return home;
  }

  it("recognizes a Bun-only ~/.bun/bin/omh install and preserves existing profiles", () => {
    const home = bunHome({ withProfile: true });
    const primary = fs.readFileSync(path.join(home, ".hermes/config.yaml"));
    const dedicated = fs.readFileSync(path.join(home, ".hermes/profiles/omh-tui/config.yaml"));
    const { res } = runInstaller(makeFakeBundle(), installArgs, { TEST_HOME: home });
    expect(res.status, res.stderr).toBe(0);
    expect(fs.readFileSync(path.join(home, ".hermes/config.yaml"))).toEqual(primary);
    expect(fs.readFileSync(path.join(home, ".hermes/profiles/omh-tui/config.yaml"))).toEqual(dedicated);
  }, 20_000);

  it("builds missing omh-tui profile via Bun OMH cache without altering default config", () => {
    const home = bunHome({ withProfile: false });
    fs.mkdirSync(path.join(home, ".local/bin"), { recursive: true });
    fs.symlinkSync(path.join(home, ".bun/bin/omh"), path.join(home, ".local/bin/omh"));
    const primary = fs.readFileSync(path.join(home, ".hermes/config.yaml"));
    const { res } = runInstaller(makeFakeBundle(), installArgs, { TEST_HOME: home });
    expect(res.status, res.stderr).toBe(0);
    expect(fs.readFileSync(path.join(home, ".hermes/config.yaml"))).toEqual(primary);
    expect(fs.readFileSync(path.join(home, ".hermes/profiles/omh-tui/config.yaml"))).toEqual(primary);
    expect(fs.existsSync(path.join(home, ".hermes/profiles/omh-tui/omh-tui-home.json"))).toBe(true);
  }, 20_000);

  it("uses the standard OMH venv sibling Python for both profile phases", () => {
    const home = profileHome();
    const bin = path.join(home, "venv/bin");
    fs.mkdirSync(bin, { recursive: true });
    fs.renameSync(path.join(home, ".local/bin/omh"), path.join(bin, "omh"));
    fs.symlinkSync("../../venv/bin/omh", path.join(home, ".local/bin/omh"));
    fs.writeFileSync(path.join(bin, "python"), `#!/bin/sh -eu
[ "$1" = -IB ]
echo "$PROFILE_PHASE" >> "$HOME/phases"
if [ "$PROFILE_PHASE" = build ]; then
  target=$HERMES_HOME/profiles/omh-tui
  mkdir -p "$target"
  cp "$HERMES_HOME/config.yaml" "$target/config.yaml"
  echo '{}' > "$target/omh-tui-home.json"
fi
`, { mode: 0o755 });
    const { res } = runInstaller(makeFakeBundle(), installArgs, { TEST_HOME: home });
    expect(res.status, res.stderr).toBe(0);
    expect(fs.readFileSync(path.join(home, "phases"), "utf8")).toBe("check\nbuild\n");
  });

  it.each(["version", "wheel", "alias"])("rejects a mismatched Bun cache (%s)", mismatch => {
    const home = bunHome({ withProfile: false });
    const cache = path.join(home, ".cache/oh-my-hermes/npm");
    const exact = path.join(cache, `6.0.0-${"a".repeat(64)}`);
    const other = path.join(cache, mismatch === "wheel" ? `6.0.0-${"b".repeat(64)}` : `5.0.0-${"a".repeat(64)}`);
    fs.renameSync(exact, other);
    if (mismatch === "alias") fs.symlinkSync(other, exact);
    const { res } = runInstaller(makeFakeBundle(), installArgs, { TEST_HOME: home });
    expect(res.status).not.toBe(0);
    expect(res.stderr).toContain("open omh once");
    expect(fs.existsSync(path.join(home, ".hermes/profiles"))).toBe(false);
    expect(fs.readFileSync(path.join(home, ".hermes/config.yaml"), "utf8")).toBe("model: bun-default\n");
  });

  it("rejects an outside OMH link before accepting an existing profile or alternative", () => {
    const home = bunHome();
    fs.mkdirSync(path.join(home, ".local/bin"), { recursive: true });
    fs.symlinkSync(path.join(bunHome(), ".bun/bin/omh"), path.join(home, ".local/bin/omh"));
    const { res } = runInstaller(makeFakeBundle(), installArgs, { TEST_HOME: home });
    expect(res.status).not.toBe(0);
    expect(res.stderr).toContain("Oh My Hermes");
    expect(fs.readFileSync(path.join(home, ".hermes/profiles/omh-tui/config.yaml"), "utf8")).toBe("model: bun-custom-profile\n");
  });

  it.runIf(process.getuid?.() === 0)("rejects a foreign-owned OMH path component", () => {
    const home = bunHome();
    fs.chownSync(path.join(home, ".bun/install/global"), 65534, 65534);
    const { res } = runInstaller(makeFakeBundle(), installArgs, { TEST_HOME: home });
    expect(res.status).not.toBe(0);
    expect(res.stderr).toContain("Oh My Hermes");
  });

  it("preserves existing profiles after an interrupted install and clean rerun", () => {
    const home = bunHome({ withProfile: true });
    const primaryPath = path.join(home, ".hermes/config.yaml");
    const dedicatedPath = path.join(home, ".hermes/profiles/omh-tui/config.yaml");
    const markerPath = path.join(home, ".hermes/profiles/omh-tui/omh-tui-home.json");
    const primary = fs.readFileSync(primaryPath);
    const dedicated = fs.readFileSync(dedicatedPath);
    const marker = fs.readFileSync(markerPath);
    const bundle = makeFakeBundle();
    const failed = runInstaller(bundle, installArgs, {
      TEST_HOME: home,
      FAIL_ONCE: "restart omher-remote-app.service",
    });
    expect(failed.res.status).not.toBe(0);
    expect(fs.readFileSync(primaryPath)).toEqual(primary);
    expect(fs.readFileSync(dedicatedPath)).toEqual(dedicated);
    expect(fs.readFileSync(markerPath)).toEqual(marker);
    const rerun = runInstaller(bundle, installArgs, {
      TEST_HOME: home,
      OMHER_INSTALL_DEST: failed.dest,
      OMHER_INSTALL_ETC: failed.etcDir,
      OMHER_INSTALL_SYSTEMD: failed.systemdDir,
    });
    expect(rerun.res.status, rerun.res.stderr).toBe(0);
    expect(fs.readFileSync(primaryPath)).toEqual(primary);
    expect(fs.readFileSync(dedicatedPath)).toEqual(dedicated);
    expect(fs.readFileSync(markerPath)).toEqual(marker);
  }, 20_000);
});
