// Per-repo settings: detected once by `setup`, confirmed by the engineer, then saved.
//
// Lookup order (later wins): detected defaults < <repo>/.rn-lanes.json (shared, optional)
// < the personal file (~/.config/rn-lanes/projects.json, keyed by the main checkout path).
// `setup` writes the personal file; a team can commit the repo file instead.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

export const PERSONAL_FILE = process.env.RN_LANES_CONFIG || join(homedir(), ".config/rn-lanes/projects.json");
export const REPO_FILE = ".rn-lanes.json";

const run = (cmd, args, cwd) => execFileSync(cmd, args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const tryRun = (cmd, args, cwd) => { try { return run(cmd, args, cwd); } catch { return null; } };
const readJson = (file) => { try { return JSON.parse(readFileSync(file, "utf8")); } catch { return null; } };

// ---- Pure helpers (unit tested) ----

const LOCKFILES = [
  ["pnpm-lock.yaml", "pnpm"], ["bun.lockb", "bun"], ["bun.lock", "bun"], ["yarn.lock", "yarn"], ["package-lock.json", "npm"],
];
export function packageManagerFrom(rootFiles) {
  for (const [file, pm] of LOCKFILES) if (rootFiles.includes(file)) return pm;
  return "npm";
}
// The command that installs exactly what the lockfile says. Yarn Berry has .yarnrc.yml.
export function installCommandFor(pm, rootFiles) {
  if (pm === "pnpm") return ["pnpm", "install", "--frozen-lockfile"];
  if (pm === "bun") return ["bun", "install", "--frozen-lockfile"];
  if (pm === "yarn") return rootFiles.includes(".yarnrc.yml") ? ["yarn", "install", "--immutable"] : ["yarn", "install", "--frozen-lockfile"];
  return ["npm", "ci"];
}
// How to run the project's own copy of the expo CLI.
export function expoCommandFor(pm) {
  if (pm === "pnpm") return ["pnpm", "exec", "expo"];
  if (pm === "yarn") return ["yarn", "expo"];
  if (pm === "bun") return ["bunx", "expo"];
  return ["npx", "expo"];
}
// The newest plain iPhone ("iPhone 17", not "iPhone 17 Pro") that the newest runtime supports.
export function pickDeviceType(runtimes) {
  const ios = runtimes.filter((r) => r.platform === "iOS" && r.isAvailable !== false)
    .sort((a, b) => a.version.localeCompare(b.version, undefined, { numeric: true }));
  const newest = ios.at(-1);
  if (!newest) return null;
  const plain = (newest.supportedDeviceTypes || []).filter((t) => /^iPhone \d+$/.test(t.name))
    .sort((a, b) => Number(a.name.split(" ")[1]) - Number(b.name.split(" ")[1]));
  const pick = plain.at(-1) || (newest.supportedDeviceTypes || []).find((t) => /^iPhone/.test(t.name));
  return pick ? { identifier: pick.identifier, name: pick.name } : null;
}
// A simulator name prefix: letters, digits and spaces from the app name.
export function prefixFrom(appName) {
  const clean = String(appName || "").replace(/[^A-Za-z0-9 ]/g, "").trim();
  return clean || "RN";
}
export function mergeConfig(...layers) {
  return Object.assign({}, ...layers.filter(Boolean));
}
// "{uid}" and "{home}" placeholders, so a saved path works for the same user on another machine.
export function expand(value) {
  return String(value).replace(/\{uid\}/g, String(process.getuid())).replace(/\{home\}/g, homedir());
}
// The names and paths derived from a config. Everything else reads these.
export function derive(repo, cfg) {
  const repoName = basename(repo);
  const device = cfg.deviceName;
  return {
    repo, repoName, cfg,
    appDir: cfg.appDir,
    worktreePath: (task) => join(dirname(repo), `${repoName}-${task}`),
    simPrefix: `${cfg.simulatorPrefix} ${device} `,
    templateName: `${cfg.simulatorPrefix} ${device} template`,
    taskSimulatorName: (task) => `${cfg.simulatorPrefix} ${device} ${task}`,
    taskLog: (task) => `/private/tmp/${repoName}-metro-${task}.log`,
    store: expand(cfg.buildStore),
    leaseRegistries: (cfg.leaseRegistries || []).map(expand),
  };
}

// ---- Detection (reads the machine) ----

export function mainRepoOf(dir) {
  const common = tryRun("git", ["-C", resolve(dir || process.cwd()), "rev-parse", "--path-format=absolute", "--git-common-dir"]);
  if (!common) return null;
  return basename(common) === ".git" ? dirname(common) : null;
}

const APP_CONFIGS = ["app.json", "app.config.ts", "app.config.js", "app.config.mjs", "app.config.cjs"];
function hasExpo(dir) {
  const pkg = readJson(join(dir, "package.json"));
  return !!(pkg && ({ ...pkg.dependencies, ...pkg.devDependencies }).expo);
}
// Folders with an Expo app config and expo in package.json, relative to the repo root.
export function findAppDirs(repo) {
  const listed = tryRun("git", ["-C", repo, "ls-files", ...APP_CONFIGS.flatMap((f) => [f, `*/${f}`])]) || "";
  const dirs = [...new Set(listed.split("\n").filter(Boolean).map((f) => dirname(f)))]
    .filter((d) => !d.includes("node_modules") && hasExpo(join(repo, d)));
  return dirs.map((d) => (d === "." ? "" : d)).sort((a, b) => a.length - b.length);
}

function expoConfig(repo, appDir, pm) {
  const [cmd, ...args] = expoCommandFor(pm);
  const out = tryRun(cmd, [...args, "config", "--json", "--type", "public"], join(repo, appDir));
  if (out) { try { return JSON.parse(out.slice(out.indexOf("{"))); } catch {} }
  return readJson(join(repo, appDir, "app.json"))?.expo || null;
}

// Untracked, gitignored .env files in the repo root and the app folder: worktrees link to them.
function envFiles(repo, appDir) {
  const out = [];
  for (const dir of [...new Set(["", appDir])]) {
    const abs = join(repo, dir);
    for (const name of existsSync(abs) ? readdirSync(abs) : []) {
      if (!/^\.env/.test(name)) continue;
      const rel = dir ? `${dir}/${name}` : name;
      if (tryRun("git", ["-C", repo, "check-ignore", "-q", rel]) !== null) out.push(rel);
    }
  }
  return out;
}

// Returns { config, notes }: notes are the guesses that the engineer should confirm.
export function detect(repo) {
  const notes = [];
  const rootFiles = readdirSync(repo);
  const pm = packageManagerFrom(rootFiles);
  const apps = findAppDirs(repo);
  if (!apps.length) throw new Error(`No Expo app found in ${repo} (an app.json or app.config.* next to a package.json with expo).`);
  const appDir = apps[0];
  if (apps.length > 1) notes.push(`appDir: several Expo apps found (${apps.map((a) => a || ".").join(", ")}); chose "${appDir || "."}".`);

  const expo = expoConfig(repo, appDir, pm);
  const bundleId = expo?.ios?.bundleIdentifier;
  if (!bundleId) {
    const slug = String(expo?.slug || basename(repo)).toLowerCase().replace(/[^a-z0-9-]/g, "");
    notes.push(
      `bundleId: the Expo config has no ios.bundleIdentifier. Add one to the app config and commit it, ` +
        `for example "ios": { "bundleIdentifier": "com.<your name>.${slug}" }, then run setup again. ` +
        `Do not only --set it here: without one, the first native build writes its own into the app config.`,
    );
  }

  const head = tryRun("git", ["-C", repo, "symbolic-ref", "--short", "refs/remotes/origin/HEAD"]);
  const hasRef = (ref) => tryRun("git", ["-C", repo, "rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
  const hasOrigin = (tryRun("git", ["-C", repo, "remote"]) || "").split("\n").includes("origin");
  const local = tryRun("git", ["-C", repo, "branch", "--show-current"]) || "main";
  const baseRef = head || ["origin/main", "origin/master"].find(hasRef) || (hasOrigin ? "origin/main" : local);
  if (!head && hasOrigin) notes.push(`baseRef: origin/HEAD is not set; guessed ${baseRef}.`);
  if (!hasOrigin) notes.push(`baseRef: no origin remote; new lanes branch from the local branch ${baseRef}.`);

  const runtimes = JSON.parse(tryRun("xcrun", ["simctl", "list", "runtimes", "available", "-j"]) || '{"runtimes":[]}').runtimes;
  const device = pickDeviceType(runtimes);
  if (!device) notes.push("deviceType: no installed iOS runtime with an iPhone; install one in Xcode > Settings > Components.");

  const linkFiles = envFiles(repo, appDir);
  if (linkFiles.length) notes.push(`linkFiles: worktrees will symlink ${linkFiles.join(", ")} to this checkout. Remove any that must differ per task.`);

  const lockfile = LOCKFILES.find(([file]) => rootFiles.includes(file))?.[0];
  const inApp = (f) => (appDir ? `${appDir}/${f}` : f);
  const config = {
    appDir,
    bundleId: bundleId || null,
    packageManager: pm,
    installCommand: installCommandFor(pm, rootFiles),
    baseRef,
    simulatorPrefix: prefixFrom(expo?.name || basename(repo)),
    deviceType: device?.identifier || null,
    deviceName: device?.name || "iPhone",
    linkFiles,
    firstPort: 8082,
    reservedPorts: [8081],
    leaseRegistries: [],
    // Files whose change makes a native build stale; save-build refuses a build older than their last commit.
    nativeInputs: [inApp("package.json"), ...APP_CONFIGS.map(inApp), "patches", ...(lockfile ? [lockfile] : [])],
    fingerprintIgnore: [],
    buildStore: `{home}/.cache/rn-lanes/${bundleId || basename(repo)}`,
    loginWarnDays: 7,
  };
  notes.push(`simulatorPrefix: simulators will be named "${config.simulatorPrefix} ${config.deviceName} <task>"; the login template "${config.simulatorPrefix} ${config.deviceName} template".`);
  return { config, notes };
}

// ---- Storage ----

export function loadConfig(repo) {
  const personal = readJson(PERSONAL_FILE)?.[repo] || null;
  const shared = readJson(join(repo, REPO_FILE));
  if (!personal && !shared) return null;
  return { config: mergeConfig(shared, personal), source: [shared && join(repo, REPO_FILE), personal && PERSONAL_FILE].filter(Boolean) };
}

export function saveConfig(repo, config) {
  const all = readJson(PERSONAL_FILE) || {};
  all[repo] = config;
  mkdirSync(dirname(PERSONAL_FILE), { recursive: true });
  writeFileSync(PERSONAL_FILE, JSON.stringify(all, null, 2) + "\n");
}

export const REQUIRED = ["appDir", "bundleId", "packageManager", "installCommand", "baseRef", "simulatorPrefix", "deviceType", "deviceName", "buildStore"];
export function missingKeys(config) {
  return REQUIRED.filter((k) => config[k] === null || config[k] === undefined);
}
