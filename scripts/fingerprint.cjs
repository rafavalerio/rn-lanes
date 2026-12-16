#!/usr/bin/env node
// The iOS native fingerprint of an Expo app folder, through the @expo/fingerprint copy that the
// checkout itself installed (so the hash follows the checkout's Expo version).
//
//   node fingerprint.cjs hash <appDir> [<out.json>]   # prints the hash; writes the full fingerprint when <out.json> is given
//   node fingerprint.cjs diff <old.json> <appDir>     # prints the native sources that changed since <old.json>
//
// Only iOS counts: an Android-only change does not make an iOS dev build stale. The generated ios/
// and android/ folders are ignored, so a checkout that has run prebuild and one that has not give
// the same hash for the same commit.
const { writeFileSync, readFileSync } = require("node:fs");

// A release bump (version, buildNumber, a string runtimeVersion) does not change what a dev build
// can run, so it must not make every saved build stale.
const options = ({ SourceSkips: S }) => ({
  platforms: ["ios"],
  silent: true,
  // react-native-config writes GeneratedDotEnv.m into its own package folder on every iOS build.
  // It is a build output, so a checkout that has built must hash the same as one that has not.
  ignorePaths: [
    "ios/**/*",
    "android/**/*",
    "**/node_modules/react-native-config/ios/ReactNativeConfig/GeneratedDotEnv.m",
    // Extra paths from the repo's settings (fingerprintIgnore), passed by task.mjs.
    ...JSON.parse(process.env.EXPO_LANES_FP_IGNORE || "[]"),
  ],
  sourceSkips: S.ExpoConfigVersions | S.ExpoConfigRuntimeVersionIfString | S.PackageJsonAndroidAndIosScriptsIfNotContainRun,
});

function load(appDir) {
  try {
    return require(require.resolve("@expo/fingerprint", { paths: [appDir] }));
  } catch {
    console.error(`@expo/fingerprint is not installed in ${appDir}. Run pnpm install first.`);
    process.exit(2);
  }
}

async function main() {
  const [command, a, b] = process.argv.slice(2);
  if (command === "hash" && a) {
    const lib = load(a);
    const fingerprint = await lib.createFingerprintAsync(a, options(lib));
    if (b) writeFileSync(b, JSON.stringify(fingerprint));
    console.log(fingerprint.hash);
    return;
  }
  if (command === "diff" && a && b) {
    const before = JSON.parse(readFileSync(a, "utf8"));
    const lib = load(b);
    const changes = await lib.diffFingerprintChangesAsync(before, b, options(lib));
    for (const change of changes) {
      const source = change.op === "added" ? change.addedSource : change.op === "removed" ? change.removedSource : change.afterSource;
      const name = source.type === "contents" ? source.id : source.filePath;
      console.log(`${change.op}\t${source.type}\t${name}\t${(source.reasons || []).join(",")}`);
    }
    return;
  }
  console.error("Use: fingerprint.cjs hash <appDir> [<out.json>] | diff <old.json> <appDir>");
  process.exit(1);
}

main().catch((error) => { console.error(error.message); process.exit(1); });
