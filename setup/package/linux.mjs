import { fixtureRepository, selectFixtureRelease } from "../release.mjs";

// Only an in-memory signed test catalog. Never take a URL, a downloader,
// an extraction path or a launcher, and never return executable bytes.
export async function verifyLinuxFixture(input) {
  const blocked = reason => ({ supported: false, verified: false, reason });
  if (input?.mode !== "fixture") return blocked("live-unverified");
  if (input.target === "ubuntu-24.04-arm64") return blocked("separate-arm64-build-and-device-required");
  if (!["ubuntu-24.04-x64", "linux-server-x64"].includes(input.target)) return blocked("target");
  const { pages, files, pin, currentVersion } = input;
  if (!Array.isArray(pages) || !(files instanceof Map)) return blocked("catalog");
  const release = await selectFixtureRelease({
    repository: fixtureRepository, target: "linux-x64", currentVersion,
  }, {
    readPage: (_, page) => pages[page - 1],
    readAsset: url => ({ url, bytes: files.get(url) }),
  }, pin);
  const { name, version, sha256, action } = release;
  return {
    supported: false, verified: true, reason: "live-unverified",
    name, version, sha256, current: action === "current",
  };
}
