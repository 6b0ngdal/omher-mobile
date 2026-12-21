import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { installArgs, makeFakeBundle, profileHome, runInstaller } from "./installerFixture.mjs";

const profile = ".hermes/profiles/omh-tui";

// Stand in for the external OMH package, not the installer's profile checks.
function freshHome() {
  const home = profileHome();
  const write = (file, body) => {
    const target = path.join(home, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, body, { mode: 0o755 });
  };
  write(".local/bin/python", "#!/bin/sh\nexec /usr/bin/python3 -B -\n");
  write("omh/paths.py", `from pathlib import Path
def default_omh_home():
    return Path.home() / ".omh"
`);
  write("omh/skin_pack.py", `RUNTIME_OWN = "own"
def effective_runtime(home):
    return "shared" if (home / "shared").exists() else RUNTIME_OWN
`);
  write("omh/tui/own_runtime.py", `from pathlib import Path
def preflight_tui_home(root):
    return "platforms:" in (root / "config.yaml").read_text()

def build_tui_home(omh, root):
    target = root / "profiles" / "omh-tui"
    target.mkdir(parents=True, exist_ok=True)
    (target / "config.yaml").write_bytes((root / "config.yaml").read_bytes())
    (target / "omh-tui-home.json").touch()
`);
  return home;
}

describe.runIf(process.platform === "linux")("first mobile install", () => {
  it("prepares the missing OMH profile from the service user's default, preserving the original", () => {
    const home = freshHome();
    const original = fs.readFileSync(path.join(home, ".hermes/config.yaml"));
    const { res } = runInstaller(makeFakeBundle(), installArgs, { TEST_HOME: home });
    expect(res.status, res.stderr).toBe(0);
    expect(fs.readFileSync(path.join(home, profile, "config.yaml"))).toEqual(original);
    expect(fs.readFileSync(path.join(home, ".hermes/config.yaml"))).toEqual(original);
  });

  it.each([
    ["Hermes Agent", ".hermes/hermes-agent/venv/bin/python", /Hermes Agent/],
    ["default config", ".hermes/config.yaml", /hermes.*setup/i],
    ["Oh My Hermes", ".local/bin/omh", /Oh My Hermes/],
    ["OMH plugin", ".hermes/plugins/omh", /omh setup/],
  ])("stops before activation and gives a remedy for a missing %s", (_, missing, remedy) => {
    const home = freshHome();
    fs.renameSync(path.join(home, missing), path.join(home, "absent"));
    const { res, dest, sysLog } = runInstaller(makeFakeBundle(), installArgs, { TEST_HOME: home });
    expect(res.status).toBe(2);
    expect(res.stderr).toMatch(remedy);
    expect(fs.existsSync(dest) || fs.existsSync(sysLog) || fs.existsSync(path.join(home, profile))).toBe(false);
  });

  it.each(["shared", "messaging", "partial"])("leaves a %s setup alone rather than forcing a second bot", mode => {
    const home = freshHome();
    if (mode === "shared") fs.mkdirSync(path.join(home, ".omh/shared"), { recursive: true });
    if (mode === "messaging") fs.appendFileSync(path.join(home, ".hermes/config.yaml"), "platforms: {test: true}\n");
    if (mode === "partial") fs.mkdirSync(path.join(home, profile), { recursive: true });
    const { res, sysLog } = runInstaller(makeFakeBundle(), installArgs, { TEST_HOME: home });
    expect(res.status).toBe(2);
    expect(fs.existsSync(sysLog)).toBe(false);
    expect(fs.existsSync(path.join(home, profile, "config.yaml"))).toBe(false);
  });

  it("preserves an existing OMH profile, including a deliberate removal before upgrade or reinstall", () => {
    const home = freshHome();
    const dir = path.join(home, profile);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "config.yaml"), "model: custom\n");
    fs.writeFileSync(path.join(dir, "omh-tui-home.json"), "{}");
    const bundle = makeFakeBundle();
    const first = runInstaller(bundle, installArgs, { TEST_HOME: home });
    expect(first.res.status, first.res.stderr).toBe(0);
    expect(fs.readFileSync(path.join(dir, "config.yaml"), "utf8")).toBe("model: custom\n");
    fs.renameSync(dir, path.join(home, "kept"));
    const env = {
      TEST_HOME: home, OMHER_INSTALL_DEST: first.dest, OMHER_INSTALL_ETC: first.etcDir,
      OMHER_INSTALL_SYSTEMD: first.systemdDir,
    };
    const refused = runInstaller(bundle, installArgs, env);
    expect(refused.res.status).toBe(2);
    expect(refused.res.stderr).toContain("--allow-restart");
    expect(fs.existsSync(refused.sysLog)).toBe(false);
    expect(fs.existsSync(dir)).toBe(false);
    for (const args of [["--allow-restart", ...installArgs], ["--uninstall"], installArgs]) {
      const { res } = runInstaller(bundle, args, env);
      expect(res.status, res.stderr).toBe(0);
      expect(fs.existsSync(dir)).toBe(false);
    }
  });
});
