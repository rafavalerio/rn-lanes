#!/usr/bin/env node
// Run tasks of an Expo / React Native app in parallel: each task gets its own git worktree, its
// own Metro port, its own iOS simulator (cloned from a logged-in template) and a dev build that is
// verified against the worktree's native fingerprint.
//
//   setup [--write] [--set key=value ...]   detect this repo's settings; --write saves them
//   config                                   print the saved settings and where they come from
//   prepare --task <slug> [--branch <name>] [--base <ref>] [--skip-install] [--simulator <name|udid>]
//                                            a new worktree; --branch may name an existing local or remote branch
//   prepare --worktree <path> [--task <slug>] [--skip-install] [--simulator <name|udid>]
//                                            make an existing worktree a lane (keeps its branch and files);
//                                            on a lane, --simulator switches its simulator
//   metro [--worktree <path>] [--clear]      start Metro for the task and connect its simulator (runs until stopped)
//   status [--worktree <path>]
//   list                                     every task, the template, saved builds, leftovers
//   prune [--yes]                            without --yes: only print what it would delete
//   native-check [--worktree <path>]         compare the native fingerprint with the installed build
//   save-build [--worktree <path>] [--app <X.app>] [--force]   after a native build
//   install-build [--worktree <path>]        install the saved build that matches the worktree
//   stop [--worktree <path>]                 stop Metro, shut the simulator down (one the user named and
//                                            that was running stays running)
//   remove [--worktree <path>]               remove the worktree and its simulator (refuses a dirty tree);
//                                            an adopted worktree stays: remove only releases the lane
//   dev-builds                               saved (verified) builds, then other copies on disk
//   template [--port <metro port>] | template --seal | template --status
//
// Settings: see lib/config.mjs. State per task: <worktree git dir>/rn-lanes.json (never tracked).
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { derive, detect, expoCommandFor, loadConfig, mainRepoOf, missingKeys, saveConfig } from "./lib/config.mjs";
import { branchWorktree, shutsDownOnStop, simulatorRefusal, taskSlugFor } from "./lib/lane.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const FINGERPRINT = join(HERE, "fingerprint.cjs");
const HOME = process.env.HOME;
const SIM_ROOT = join(HOME, "Library/Developer/CoreSimulator/Devices");
const DERIVED_DATA = join(HOME, "Library/Developer/Xcode/DerivedData");
const PREPARE_LOCK = `/private/tmp/rn-lanes-prepare-${process.getuid()}.lock`;

const fail = (message) => { console.error(message); process.exit(1); };
const run = (cmd, args, cwd) => execFileSync(cmd, args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const tryRun = (cmd, args, cwd) => { try { return run(cmd, args, cwd); } catch { return null; } };
const short = (hash) => (hash ? hash.slice(0, 10) : "none");
const day = (ms) => new Date(ms).toISOString().slice(0, 16).replace("T", " ");
const readJson = (file) => { try { return JSON.parse(readFileSync(file, "utf8")); } catch { return null; } };
const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
// Paths through a symlink (/tmp and /private/tmp) count as the same.
const samePath = (a, b) => { try { return realpathSync(a) === realpathSync(b); } catch { return a === b; } };
const pidAlive = (pid) => { try { return !!pid && process.kill(pid, 0); } catch { return false; } };

const FLAGS = { "--skip-install": "skipInstall", "--seal": "seal", "--status": "status", "--yes": "yes", "--force": "force", "--write": "write", "--clear": "clear" };
const VALUES = ["--task", "--branch", "--base", "--worktree", "--simulator", "--port", "--app", "--repo"];
function parse(argv) {
  const out = { command: argv[0], set: [] };
  for (let i = 1; i < argv.length; i++) {
    const word = argv[i];
    if (FLAGS[word]) { out[FLAGS[word]] = true; continue; }
    if (word === "--set") { out.set.push(argv[++i] ?? fail("Missing value for --set")); continue; }
    if (!VALUES.includes(word)) fail(`Unknown option: ${word}`);
    out[word.slice(2)] = argv[++i] ?? fail(`Missing value for ${word}`);
  }
  return out;
}

const opts = parse(process.argv.slice(2));
const REPO = mainRepoOf(opts.worktree || opts.repo || process.cwd())
  || fail(`Not inside a git checkout (or a worktree of one): ${opts.worktree || opts.repo || process.cwd()}`);
let X; // derived settings; set by needConfig()
function needConfig() {
  const loaded = loadConfig(REPO);
  if (!loaded) fail(`No settings for ${REPO}. Run setup first (setup, confirm with the engineer, then setup --write).`);
  const missing = missingKeys(loaded.config);
  if (missing.length) fail(`Settings for ${REPO} lack: ${missing.join(", ")}. Run setup --write --set <key>=<value>.`);
  X = derive(REPO, loaded.config);
  return X;
}

// ---- Settings commands ----

function setup() {
  const { config, notes } = detect(REPO);
  const saved = loadConfig(REPO)?.config;
  const merged = { ...config, ...saved };
  for (const pair of opts.set) {
    const at = pair.indexOf("=");
    if (at < 1) fail(`--set needs key=value, got ${pair}`);
    const key = pair.slice(0, at);
    const raw = pair.slice(at + 1);
    let value;
    try { value = JSON.parse(raw); } catch { value = raw; } // JSON for arrays, numbers, null; else a string
    merged[key] = value;
  }
  if (!opts.write) {
    console.log(`Settings for ${REPO}${saved ? " (saved values kept over detected ones)" : " (detected, not saved yet)"}:`);
    console.log(JSON.stringify(merged, null, 2));
    console.log("\nConfirm with the engineer:");
    for (const note of notes) console.log(`- ${note}`);
    const missing = missingKeys(merged);
    if (missing.length) console.log(`- Missing, must be set: ${missing.join(", ")}`);
    return console.log("\nThen save: setup --write [--set key=value ...]. Values are JSON when they parse as JSON.");
  }
  const missing = missingKeys(merged);
  if (missing.length) fail(`Cannot save: ${missing.join(", ")} must be set (--set key=value).`);
  saveConfig(REPO, merged);
  console.log(`Saved the settings for ${REPO}.`);
}

function showConfig() {
  const loaded = loadConfig(REPO);
  if (!loaded) return console.log(`No settings for ${REPO}. Run setup.`);
  console.log(`Settings for ${REPO}, from ${loaded.source.join(" + ")}:`);
  console.log(JSON.stringify(loaded.config, null, 2));
  const missing = missingKeys(loaded.config);
  if (missing.length) console.log(`Missing: ${missing.join(", ")}`);
}

// ---- Machine state ----

const listener = (port) => tryRun("lsof", ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-t"])?.split("\n")[0] || null;
const leases = () => X.leaseRegistries.flatMap((file) => readJson(file) || []);
const devices = () => Object.values(JSON.parse(run("xcrun", ["simctl", "list", "devices", "available", "-j"])).devices).flat();
const byName = (name) => devices().find((d) => d.name === name) || null;
const byUdid = (udid) => (udid ? devices().find((d) => d.udid === udid) || null : null);
const servedRoot = (pid) => {
  const cwd = pid && tryRun("lsof", ["-a", "-p", String(pid), "-d", "cwd", "-Fn"])?.split("\n").find((l) => l.startsWith("n"))?.slice(1);
  return cwd ? tryRun("git", ["-C", cwd, "rev-parse", "--show-toplevel"]) || cwd : null;
};

function worktreeRoot(path) {
  const root = tryRun("git", ["-C", resolve(path || process.cwd()), "rev-parse", "--show-toplevel"]);
  if (!root) fail(`Not inside a git checkout: ${path || process.cwd()}`);
  return root;
}
const stateFile = (root) => join(resolve(root, run("git", ["-C", root, "rev-parse", "--git-dir"])), "rn-lanes.json");
function readState(root) {
  const state = readJson(stateFile(root));
  if (state) return state;
  if (root === REPO) fail(`${root} is the main checkout, not a lane. Lane commands work in a lane's worktree.`);
  fail(`${root} is not a lane yet. To make it one, keeping its branch and files: prepare --worktree ${root}`);
}
// The lane state of a folder, or null when it is not a lane (or not a git checkout).
const laneStateAt = (path) => {
  const gitDir = existsSync(path) && tryRun("git", ["-C", path, "rev-parse", "--git-dir"]);
  return gitDir ? readJson(join(resolve(path, gitDir), "rn-lanes.json")) : null;
};
const writeState = (root, state) => writeFileSync(stateFile(root), JSON.stringify(state, null, 2) + "\n");

// Every task's state, from the main repo's worktree metadata. This also finds a task whose folder
// was deleted by hand (git still lists it as prunable until git worktree prune).
function taskStates() {
  const dir = join(REPO, ".git/worktrees");
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .map((name) => readJson(join(dir, name, "rn-lanes.json")))
    .filter(Boolean)
    .map((state) => ({ ...state, present: existsSync(state.path) }));
}

// One prepare at a time through the git steps and the port choice: parallel fetches and worktree
// adds collide on git's lock files, and two runs could choose the same port.
function withPrepareLock(fn) {
  const deadline = Date.now() + 180_000; // a fetch can take a while
  for (;;) {
    try { mkdirSync(PREPARE_LOCK); break; } catch {
      const owner = Number(readJson(join(PREPARE_LOCK, "owner.json"))?.pid);
      if (owner && !pidAlive(owner)) { rmSync(PREPARE_LOCK, { recursive: true, force: true }); continue; }
      if (Date.now() > deadline) fail(`Another prepare holds ${PREPARE_LOCK}. Retry when it finishes.`);
      sleepSync(250);
    }
  }
  writeFileSync(join(PREPARE_LOCK, "owner.json"), JSON.stringify({ pid: process.pid }));
  try { return fn(); } finally { rmSync(PREPARE_LOCK, { recursive: true, force: true }); }
}

// A port stays reserved for its task from prepare to remove (the task's state holds it), even
// while its Metro is stopped. Leases from other tools and live listeners count too.
function freePort() {
  const taken = new Set([...X.cfg.reservedPorts, ...leases().map((lease) => lease.port), ...taskStates().map((s) => s.port)]);
  const first = X.cfg.firstPort;
  for (let port = first; port < first + 40; port++) {
    if (taken.has(port) || listener(port)) continue;
    return port;
  }
  fail(`No free Metro port between ${first} and ${first + 39}. Run list and prune.`);
}

function newestRuntimeFor(deviceType) {
  const runtimes = JSON.parse(run("xcrun", ["simctl", "list", "runtimes", "available", "-j"])).runtimes
    .filter((r) => r.platform === "iOS" && r.supportedDeviceTypes?.some((t) => t.identifier === deviceType));
  if (!runtimes.length) fail(`No installed iOS runtime supports ${deviceType}. Install one in Xcode > Settings > Components.`);
  runtimes.sort((a, b) => a.version.localeCompare(b.version, undefined, { numeric: true }));
  return runtimes.at(-1).identifier;
}
const createSimulator = (name) => run("xcrun", ["simctl", "create", name, X.cfg.deviceType, newestRuntimeFor(X.cfg.deviceType)]);

// An explicit choice: exact name or udid. Booted or shut down, but not the template, not leased by
// another tool, and not another lane's. `root` is the lane it is for (its own claim does not count).
function explicitSimulator(wanted, root) {
  const sim = devices().find((d) => d.udid.toLowerCase() === wanted.toLowerCase() || d.name === wanted);
  if (!sim) fail(`No available simulator named or with udid "${wanted}".`);
  const claimedBy = new Map(taskStates().filter((s) => s.udid && !samePath(s.path, root)).map((s) => [s.udid.toLowerCase(), s.task]));
  const leased = new Set(leases().map((lease) => lease.udid.toLowerCase()));
  const refusal = simulatorRefusal(sim, { templateName: X.templateName, leased, claimedBy });
  if (refusal) fail(refusal);
  const wasBooted = sim.state === "Booted";
  const note = wasBooted
    ? "the simulator you named; it was already running, so stop leaves it running, and the app on it now connects to this lane's Metro"
    : "the simulator you named";
  return { sim, created: false, fromTemplate: false, wasBooted, note };
}

// The default: a new simulator for this task only. A clone of the sealed template carries its
// Keychain (the login) and its installed dev build; otherwise a fresh device.
function newTaskSimulator(task) {
  const name = X.taskSimulatorName(task);
  if (byName(name)) fail(`A simulator named "${name}" already exists. Run list and prune, or pick another --task.`);
  const template = byName(X.templateName);
  if (template && template.state === "Shutdown") {
    const udid = run("xcrun", ["simctl", "clone", template.udid, name]);
    return { sim: byUdid(udid), created: true, fromTemplate: true, note: `cloned from ${X.templateName}: logged in if the template was` };
  }
  const udid = createSimulator(name);
  const why = template
    ? `WARNING: ${X.templateName} is ${template.state}, so it cannot be cloned; run template --seal when its login is done`
    : `no ${X.templateName} yet; run template once so new simulators start logged in`;
  return { sim: byUdid(udid), created: true, fromTemplate: false, note: `fresh device, log in by hand (${why})` };
}

// ---- Native fingerprint and the build store ----

const buildsDir = () => join(X.store, "builds"); // builds/<fingerprint>/{<App>.app, fingerprint.json, meta.json}
const unverifiedDir = () => join(X.store, "unverified"); // the newest unverified copy, a last resort
const templateFile = () => join(X.store, "template.json");
const appIn = (dir) => (existsSync(dir) ? readdirSync(dir).find((f) => f.endsWith(".app")) : null);
const fpEnv = () => ({ ...process.env, RN_LANES_FP_IGNORE: JSON.stringify(X.cfg.fingerprintIgnore || []) });

// The checkout's iOS native fingerprint, or null when it cannot be computed (no node_modules yet).
function fingerprintOf(root, outFile) {
  const args = [FINGERPRINT, "hash", join(root, X.appDir)];
  if (outFile) args.push(outFile);
  const result = spawnSync(process.execPath, args, { encoding: "utf8", env: fpEnv() });
  if (result.status !== 0) { console.error(`Fingerprint failed in ${root}: ${(result.stderr || "").trim()}`); return null; }
  return result.stdout.trim().split("\n").at(-1);
}
function fingerprintDiff(oldFile, root) {
  return (spawnSync(process.execPath, [FINGERPRINT, "diff", oldFile, join(root, X.appDir)], { encoding: "utf8", env: fpEnv() }).stdout || "")
    .split("\n").filter(Boolean);
}

function savedBuilds() {
  if (!existsSync(buildsDir())) return [];
  return readdirSync(buildsDir())
    .map((hash) => ({ hash, dir: join(buildsDir(), hash), meta: readJson(join(buildsDir(), hash, "meta.json")) }))
    .map((b) => ({ ...b, app: appIn(b.dir) && join(b.dir, appIn(b.dir)) }))
    .filter((b) => b.meta && b.app)
    .sort((a, b) => b.meta.savedAt.localeCompare(a.meta.savedAt));
}
const savedBuild = (hash) => (hash && savedBuilds().find((b) => b.hash === hash)) || null;

const bundleIdOf = (app) => tryRun("plutil", ["-extract", "CFBundleIdentifier", "raw", "-o", "-", join(app, "Info.plist")]);
// When the app was built. Xcode signs the app on every build, but leaves Info.plist alone when its
// contents did not change, so the signature is the reliable date.
const appTime = (app) => {
  const signature = join(app, "_CodeSignature/CodeResources");
  return lstatSync(existsSync(signature) ? signature : join(app, "Info.plist")).mtimeMs;
};
function installedOn(udid) {
  const dir = join(SIM_ROOT, udid, "data/Containers/Bundle/Application");
  const found = tryRun("find", [dir, "-maxdepth", "2", "-name", "*.app", "-type", "d"]) || "";
  return found.split("\n").filter(Boolean).find((app) => bundleIdOf(app) === X.cfg.bundleId) || null;
}
// Xcode builds of the app, with the workspace each one was built from.
function derivedDataBuilds() {
  const out = [];
  for (const name of existsSync(DERIVED_DATA) ? readdirSync(DERIVED_DATA) : []) {
    const workspace = tryRun("plutil", ["-extract", "WorkspacePath", "raw", "-o", "-", join(DERIVED_DATA, name, "info.plist")]);
    const products = join(DERIVED_DATA, name, "Build/Products/Debug-iphonesimulator");
    if (!workspace || !existsSync(products)) continue;
    for (const entry of readdirSync(products)) {
      const app = join(products, entry);
      if (entry.endsWith(".app") && bundleIdOf(app) === X.cfg.bundleId) out.push({ app, workspace });
    }
  }
  return out;
}
// Every copy of the app on disk, newest first. None of them has a known fingerprint.
function findDevBuilds() {
  const candidates = [];
  for (const d of devices()) { const app = installedOn(d.udid); if (app) candidates.push({ app, from: `simulator ${d.name}` }); }
  for (const b of derivedDataBuilds()) candidates.push({ app: b.app, from: `Xcode DerivedData (${b.workspace})` });
  const copy = appIn(unverifiedDir());
  if (copy) candidates.push({ app: join(unverifiedDir(), copy), from: "saved unverified copy" });
  return candidates.map((c) => ({ ...c, mtime: appTime(c.app) })).sort((a, b) => b.mtime - a.mtime);
}

// The dev-client link opens the dev build against one Metro port.
function openDevClient(udid, port) {
  const app = installedOn(udid);
  if (!app) return false;
  const types = JSON.parse(tryRun("plutil", ["-extract", "CFBundleURLTypes", "json", "-o", "-", join(app, "Info.plist")]) || "[]");
  const scheme = types.flatMap((t) => t.CFBundleURLSchemes || []).find((x) => x.startsWith("exp+"));
  if (!scheme) return false;
  run("xcrun", ["simctl", "openurl", udid, `${scheme}://expo-development-client/?url=${encodeURIComponent(`http://127.0.0.1:${port}`)}`]);
  return true;
}

function bootAndWait(sim) {
  if (sim.state !== "Booted") run("xcrun", ["simctl", "boot", sim.udid]);
  // A link sent before the boot completes fails; wait for it.
  run("xcrun", ["simctl", "bootstatus", sim.udid, "-b"]);
}

// Installs the saved build whose fingerprint is `want`. Without one, installs the newest copy on
// disk and says it is unverified. `current` is the fingerprint of the build already on the
// simulator, when known. Leaves the simulator booted.
// Returns { hash, message }: hash is the installed build's fingerprint, or null when unverified.
function ensureDevBuild(sim, want, current) {
  bootAndWait(sim);
  const match = savedBuild(want);
  if (match) {
    if (current === want && installedOn(sim.udid)) return { hash: want, message: `the verified dev build is already installed (fingerprint ${short(want)})` };
    run("xcrun", ["simctl", "install", sim.udid, match.app]);
    return { hash: want, message: `installed the verified dev build for fingerprint ${short(want)} (built ${day(match.meta.builtAtMs)} on ${match.meta.branch})` };
  }
  const why = want ? `no saved build matches fingerprint ${short(want)}` : "the fingerprint could not be computed";
  const mine = installedOn(sim.udid);
  const newest = findDevBuilds()[0];
  let message;
  if (mine && (!newest || newest.app === mine || appTime(mine) >= newest.mtime - 1000)) {
    message = `kept the dev build already on ${sim.name}`;
  } else if (newest) {
    run("xcrun", ["simctl", "install", sim.udid, newest.app]);
    message = `installed the newest dev build on disk, from ${newest.from} (${day(newest.mtime)})`;
  } else {
    return { hash: null, message: `WARNING: no dev build of ${X.cfg.bundleId} found anywhere; build it once natively, then run save-build` };
  }
  const copy = appIn(unverifiedDir());
  if (newest && !newest.app.startsWith(unverifiedDir()) && (!copy || newest.mtime > appTime(join(unverifiedDir(), copy)))) {
    rmSync(unverifiedDir(), { recursive: true, force: true });
    mkdirSync(unverifiedDir(), { recursive: true });
    run("cp", ["-R", "-p", newest.app, unverifiedDir()]);
  }
  return { hash: null, message: `UNVERIFIED: ${why}; ${message}. Run native-check before you trust a result` };
}

// ---- Template metadata (login age and installed build) ----

const templateMeta = () => readJson(templateFile()) || {};
const writeTemplateMeta = (meta) => { mkdirSync(X.store, { recursive: true }); writeFileSync(templateFile(), JSON.stringify(meta, null, 2) + "\n"); };
function loginAgeNote() {
  const { sealedAt } = templateMeta();
  if (!sealedAt) return "The template has no recorded seal date; if the app opens logged out, run template and log in again.";
  const days = Math.floor((Date.now() - Date.parse(sealedAt)) / 86_400_000);
  const age = `The template login was sealed ${days} day(s) ago (${day(Date.parse(sealedAt))}).`;
  const limit = X.cfg.loginWarnDays;
  return limit && days >= limit
    ? `WARNING: ${age} The session may have expired: if the app opens logged out, run template, log in, then template --seal.`
    : age;
}

// ---- Task commands ----

function fetchBase(base) {
  const remotes = (tryRun("git", ["-C", REPO, "remote"]) || "").split("\n").filter(Boolean);
  const slash = base.indexOf("/");
  if (slash > 0 && remotes.includes(base.slice(0, slash))) {
    const [remote, ref] = [base.slice(0, slash), base.slice(slash + 1)];
    console.log(`Fetching ${ref} from ${remote}...`);
    run("git", ["-C", REPO, "fetch", remote, ref]);
  }
  if (!tryRun("git", ["-C", REPO, "rev-parse", "--verify", "--quiet", `${base}^{commit}`])) fail(`Base ${base} is not a commit in ${REPO}.`);
}

// Fetches `branch` from the base's remote (or origin). Returns "<remote>/<branch>" when the remote
// has it, else null.
function remoteBranch(base, branch) {
  const remotes = (tryRun("git", ["-C", REPO, "remote"]) || "").split("\n").filter(Boolean);
  const first = base.split("/")[0];
  const remote = remotes.includes(first) ? first : remotes.includes("origin") ? "origin" : null;
  if (!remote || tryRun("git", ["-C", REPO, "fetch", remote, branch]) === null) return null;
  return tryRun("git", ["-C", REPO, "rev-parse", "--verify", "--quiet", `refs/remotes/${remote}/${branch}`]) ? `${remote}/${branch}` : null;
}

const SLUG = /^[a-z0-9][a-z0-9-]*$/;
function checkTask(task) {
  if (!task || !SLUG.test(task)) fail("--task must be a kebab-case slug, e.g. profile-header");
  if (task === "template") fail("--task template is reserved for the login template simulator.");
  const other = taskStates().find((s) => s.task === task);
  if (other) fail(`Lane ${task} already exists, in ${other.path}. Resume it (status --worktree ${other.path}), or pick another --task.`);
}

// Checks the simulator choice before any work, so a bad choice fails before the worktree and the install.
function checkSimulator(task, root) {
  if (opts.simulator) return explicitSimulator(opts.simulator, root);
  const name = X.taskSimulatorName(task);
  if (byName(name)) fail(`A simulator named "${name}" already exists. Pass --simulator "${name}" to use it, run list and prune, or pick another --task.`);
}

// Git allows one checkout per branch: point at the checkout that has it.
function branchTaken(branch, where) {
  if (where === REPO) fail(`Branch ${branch} is checked out in the main checkout, which is the engineer's. Ask them to switch it to another branch first, or work in the main checkout if they ask you to.`);
  const lane = laneStateAt(where);
  fail(lane
    ? `Branch ${branch} is lane ${lane.task}, in ${where}. Resume that lane: status --worktree ${where}`
    : `Branch ${branch} is checked out in the worktree ${where}. Make that worktree a lane instead: prepare --worktree ${where}`);
}

// A new lane in a new worktree. --branch may name a branch that exists, locally or on the remote:
// the lane then works on it instead of starting a new one from the base.
function prepare() {
  if (opts.worktree) {
    if (opts.branch || opts.base) fail("--branch and --base do not go with --worktree: an existing worktree keeps its own branch.");
    return prepareExisting();
  }
  checkTask(opts.task);
  const base = opts.base || X.cfg.baseRef;
  const branch = opts.branch || opts.task;
  const path = X.worktreePath(opts.task);
  if (existsSync(path)) {
    const lane = laneStateAt(path);
    fail(lane
      ? `${path} is already lane ${lane.task}. Resume it: status --worktree ${path}`
      : `${path} already exists. To make it a lane, keeping its branch and files: prepare --worktree ${path}. Or pick another --task.`);
  }
  const local = !!tryRun("git", ["-C", REPO, "rev-parse", "--verify", "--quiet", `refs/heads/${branch}`]);
  if (local && !opts.branch) fail(`Branch ${branch} already exists. To work on it in this lane, pass --branch ${branch}; for a new branch, pass another --branch.`);
  if (local) {
    const where = branchWorktree(run("git", ["-C", REPO, "worktree", "list", "--porcelain"]), branch);
    if (where) branchTaken(branch, where);
  }
  checkSimulator(opts.task, path);

  let how;
  const state = withPrepareLock(() => {
    if (local) {
      run("git", ["-C", REPO, "worktree", "add", path, branch]);
      how = `the existing branch ${branch}`;
    } else {
      const remote = opts.branch ? remoteBranch(base, branch) : null;
      if (remote) {
        // The local branch tracks the remote one, so pull and push work as in any checkout of it.
        run("git", ["-C", REPO, "worktree", "add", "--track", "-b", branch, path, remote]);
        how = `a new local branch ${branch} that tracks ${remote}`;
      } else {
        fetchBase(base);
        // --no-track: the branch does not track the base (push sets its own upstream), and git writes
        // nothing to .git/config, which another prepare may hold locked.
        run("git", ["-C", REPO, "worktree", "add", "--no-track", "-b", branch, path, base]);
        how = `a new branch ${branch} from ${base}`;
      }
    }
    const s = { task: opts.task, branch, base, path, port: freePort(), log: X.taskLog(opts.task), createdAt: new Date().toISOString(), createdWorktree: true };
    writeState(path, s);
    return s;
  });
  console.log(`Worktree ${path} on ${how} (${run("git", ["-C", path, "rev-parse", "--short", "HEAD"])}).`);
  console.log(`Reserved Metro port ${state.port} for this task.`);
  setUpLane(path, state, !opts.skipInstall);
}

// prepare --worktree: makes an existing worktree a lane, with its branch and files as they are. On
// a worktree that is already a lane, --simulator switches the lane's simulator.
function prepareExisting() {
  const root = worktreeRoot(opts.worktree);
  if (root === REPO) fail(`${root} is the main checkout, which is the engineer's. Work there only when they ask, with their own Metro and simulator. A lane is a worktree.`);
  const existing = laneStateAt(root);
  if (existing && opts.simulator) return switchSimulator(root, existing);
  if (existing) {
    console.log(`${root} is already lane ${existing.task}. Nothing to prepare: resume it (status, then metro if Metro is not running).`);
    return console.log(`\nSTATE ${JSON.stringify(existing)}`);
  }
  const task = opts.task || taskSlugFor(basename(root), X.repoName);
  checkTask(task);
  checkSimulator(task, root);
  const branch = tryRun("git", ["-C", root, "branch", "--show-current"]) || "(detached)";
  const state = withPrepareLock(() => {
    const s = { task, branch, base: X.cfg.baseRef, path: root, port: freePort(), log: X.taskLog(task), createdAt: new Date().toISOString(), createdWorktree: false };
    writeState(root, s);
    return s;
  });
  console.log(`Made ${root} lane ${task}, on its branch ${branch} (${run("git", ["-C", root, "rev-parse", "--short", "HEAD"])}). Its files stay as they are; remove only releases the lane and never deletes this worktree.`);
  console.log(`Reserved Metro port ${state.port} for this task.`);
  const installed = existsSync(join(root, "node_modules"));
  if (installed && !opts.skipInstall) console.log("Dependencies are already installed, so the install is skipped. If the lockfile changed since, run the install in the worktree, then install-build.");
  setUpLane(root, state, !opts.skipInstall && !installed);
}

// The steps every new lane shares: local files, install, fingerprint, simulator, dev build.
function setUpLane(path, state, install) {
  for (const file of X.cfg.linkFiles || []) {
    const source = join(REPO, file);
    const link = join(path, file);
    if (!existsSync(source)) { console.log(`Not linked: ${file} does not exist in ${REPO}.`); continue; }
    try { lstatSync(link); continue; } catch {} // a file or a link is there already, even a broken link
    mkdirSync(dirname(link), { recursive: true });
    symlinkSync(source, link);
    console.log(`Linked ${file} to the main checkout's file.`);
  }

  if (install) {
    const [cmd, ...args] = X.cfg.installCommand;
    console.log(`Running ${X.cfg.installCommand.join(" ")}...`);
    const result = spawnSync(cmd, args, { cwd: path, stdio: "inherit" });
    if (result.status !== 0) fail("The install failed. The worktree stays in place; fix the cause and rerun the install in it.");
  }

  console.log("Computing the iOS native fingerprint...");
  state.fingerprint = fingerprintOf(path);

  const { sim, created, fromTemplate, wasBooted, note } = opts.simulator ? explicitSimulator(opts.simulator, path) : newTaskSimulator(state.task);
  // Save the state before the boot, so remove still finds a simulator this run created if a later step fails.
  Object.assign(state, { udid: sim.udid, simulator: sim.name, createdSimulator: created, simulatorWasBooted: !!wasBooted });
  writeState(path, state);
  const build = ensureDevBuild(sim, state.fingerprint, fromTemplate ? templateMeta().buildHash : null);
  state.buildHash = build.hash;
  writeState(path, state);
  console.log(`Simulator: ${sim.name} (${sim.udid}), ${note}.`);
  if (fromTemplate) console.log(loginAgeNote());
  console.log(`Dev build: ${build.message}.`);
  console.log(`Metro port: ${state.port}. Log file: ${state.log}`);
  console.log(`\nSTATE ${JSON.stringify(state)}`);
}

// Moves a lane to the simulator the engineer named. The lane's own previous simulator (one prepare
// created) is deleted; one the engineer named before goes back as it was.
function switchSimulator(root, s) {
  if (listener(s.port)) fail(`Metro runs on port ${s.port}. Run stop --worktree ${root} first, then switch, then start metro again.`);
  const { sim, wasBooted, note } = explicitSimulator(opts.simulator, root);
  if (sim.udid === s.udid) return console.log(`${sim.name} is already the simulator of lane ${s.task}.`);
  const before = { ...s };
  Object.assign(s, { udid: sim.udid, simulator: sim.name, createdSimulator: false, simulatorWasBooted: wasBooted, buildHash: null });
  writeState(root, s);
  if (before.udid && byUdid(before.udid)) {
    if (before.createdSimulator) deleteSimulator(before.udid, before.simulator);
    else if (shutsDownOnStop(before) && tryRun("xcrun", ["simctl", "shutdown", before.udid]) !== null) console.log(`Shut down ${before.simulator}, the lane's previous simulator.`);
  }
  console.log("Computing the iOS native fingerprint...");
  s.fingerprint = fingerprintOf(root);
  const build = ensureDevBuild(sim, s.fingerprint, null);
  s.buildHash = build.hash;
  writeState(root, s);
  console.log(`Simulator: ${sim.name} (${sim.udid}), ${note}.`);
  console.log(`Dev build: ${build.message}.`);
  console.log(`\nSTATE ${JSON.stringify(s)}`);
}

// Starts Metro for the task, opens the dev build on the task's simulator through its dev-client
// link, and checks that exactly that simulator connected. Runs until Metro stops.
async function metro() {
  const root = worktreeRoot(opts.worktree);
  const s = readState(root);
  const port = s.port;
  const pid = listener(port);
  if (pid && servedRoot(pid) === root) fail(`Metro already serves this worktree on port ${port} (PID ${pid}). Keep using it; run stop first only to restart it.`);
  if (pid) fail(`Port ${port} already has a listener (PID ${pid}, serving ${servedRoot(pid)}). Run stop first.`);
  const sim = byUdid(s.udid) || fail(`The task simulator ${s.simulator} (${s.udid}) is missing.`);
  const [cmd, ...args] = expoCommandFor(X.cfg.packageManager);
  const expoArgs = [...args, "start", "--dev-client", "--port", String(port), ...(opts.clear ? ["--clear"] : [])];
  console.log(`Starting ${cmd} ${expoArgs.join(" ")} in ${join(root, X.appDir)}`);
  const child = spawn(cmd, expoArgs, { cwd: join(root, X.appDir), stdio: "inherit", env: process.env });
  let startError;
  child.on("error", (error) => { startError = error; });
  const alive = () => child.exitCode === null && child.signalCode === null;
  const stopChild = () => { if (alive()) child.kill("SIGINT"); };
  process.on("SIGINT", stopChild);
  process.on("SIGTERM", stopChild);
  const quit = (message) => { stopChild(); fail(message); };
  const targets = async () => (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json())
    .filter((t) => /React Native/i.test(t.description || ""));

  for (let i = 0; ; i++) {
    if (startError) quit(`Metro could not start: ${startError.message}`);
    if (!alive()) fail(`Metro exited before port ${port} was ready.`);
    try { if (/running/.test(await (await fetch(`http://127.0.0.1:${port}/status`)).text())) break; } catch {}
    if (i >= 120) quit(`Metro did not answer on port ${port} within 120 s.`);
    await sleep(1000);
  }
  if (servedRoot(listener(port)) !== root) quit(`Port ${port} serves another checkout, not ${root}.`);
  const before = new Set((await targets()).map((t) => t.id));
  bootAndWait(sim);
  if (!openDevClient(sim.udid, port)) quit(`${X.cfg.bundleId} is not installed on ${sim.name}, or it has no exp+ dev-client scheme.`);
  console.log(`Opened the dev build on ${sim.name}. If iOS asks "Open in ...?", tap Open.`);
  let connected;
  for (let i = 0; i < 120 && !connected; i++) {
    if (!alive()) fail("Metro exited while the app was connecting.");
    const fresh = (await targets().catch(() => [])).filter((t) => !before.has(t.id));
    if (fresh.length > 1) quit(`Expected one new app on port ${port}; ${fresh.length} connected.`);
    connected = fresh[0];
    if (!connected) await sleep(1000);
  }
  if (!connected) quit(`No app connected to port ${port} within 120 s. Look at the simulator: a prompt or an error may wait for a tap.`);
  if (!connected.title.includes(sim.name)) quit(`The app that connected (${connected.title}) is not on ${sim.name}.`);
  console.log(`Connected one app target on port ${port} from ${root} on ${sim.name}.`);
  const code = alive() ? await new Promise((done) => child.once("exit", done)) : child.exitCode;
  process.exitCode = code || 0;
}

function status() {
  const root = worktreeRoot(opts.worktree);
  const s = readState(root);
  const pid = listener(s.port);
  const serves = servedRoot(pid);
  const sim = byUdid(s.udid);
  console.log(`Task       ${s.task}  (branch ${run("git", ["-C", root, "branch", "--show-current"])})`);
  console.log(`Worktree   ${root}${s.createdWorktree === false ? "  (adopted: remove only releases the lane)" : ""}`);
  console.log(`Metro      port ${s.port}: ${pid ? `PID ${pid}, serves ${serves}${serves === root ? "" : "  <-- NOT this worktree"}` : "not running"}`);
  console.log(`Simulator  ${sim ? `${sim.name} ${sim.state}` : "missing"} (${s.udid || "none"})${s.createdSimulator === false ? "  (named by the user: remove keeps it)" : ""}`);
  console.log(`Dev build  ${s.buildHash ? `verified, fingerprint ${short(s.buildHash)}` : "UNVERIFIED (run native-check)"}`);
  console.log(`Log        ${s.log}`);
  console.log(`Uncommitted ${run("git", ["-C", root, "status", "--porcelain"]).split("\n").filter(Boolean).length} file(s)`);
}

// Compares the worktree's native fingerprint now with the fingerprint of the installed build.
function nativeCheck() {
  const root = worktreeRoot(opts.worktree);
  const s = readState(root);
  const now = fingerprintOf(root);
  if (!now) fail("Cannot compute the native fingerprint. Are the dependencies installed in this worktree?");
  const next = savedBuild(now)
    ? `A saved build matches the worktree now: run install-build --worktree ${root}.`
    : `No saved build matches fingerprint ${short(now)}. Build natively in this worktree (on its own simulator), then run save-build --worktree ${root}.`;

  if (s.buildHash === now) return console.log(`Native layer matches the installed dev build (fingerprint ${short(now)}). JS-only: the installed build is enough.`);

  const installed = savedBuild(s.buildHash);
  if (installed && existsSync(join(installed.dir, "fingerprint.json"))) {
    console.log(`NATIVE CHANGE: the installed build has fingerprint ${short(s.buildHash)}, the worktree now has ${short(now)}. Changed native sources:`);
    const lines = fingerprintDiff(join(installed.dir, "fingerprint.json"), root);
    for (const line of lines.slice(0, 30)) console.log(`  ${line}`);
    if (lines.length > 30) console.log(`  ... and ${lines.length - 30} more`);
    return console.log(next);
  }

  // The installed build has no known fingerprint: fall back to a path check against the base.
  console.log(`UNVERIFIED: the installed dev build has no recorded fingerprint, so it may not match this branch (fingerprint ${short(now)}).`);
  const inputs = X.cfg.nativeInputs || [];
  const changed = run("git", ["-C", root, "diff", "--name-only", s.base]).split("\n").filter(Boolean);
  const native = changed.filter((f) => inputs.some((p) => f === p || f.startsWith(`${p}/`)) || f.endsWith(".podspec"));
  if (native.length) { console.log(`Native inputs changed since ${s.base}:`); for (const f of native) console.log(`  ${f}`); }
  else console.log(`No native input changed since ${s.base}, but the build itself may come from another branch.`);
  console.log(next);
}

// Stores a native build under the fingerprint of the checkout that built it.
function saveBuild() {
  const root = worktreeRoot(opts.worktree);
  let app = opts.app && resolve(opts.app);
  if (!app) {
    const mine = derivedDataBuilds().filter((b) => b.workspace.startsWith(join(root, X.appDir, "ios") + "/"));
    mine.sort((a, b) => appTime(b.app) - appTime(a.app));
    app = mine[0]?.app;
    if (!app) fail(`No simulator build of ${X.cfg.bundleId} from ${root} in Xcode DerivedData. Build it (expo run:ios) or pass --app <path to the .app>.`);
  }
  if (!existsSync(join(app, "Info.plist")) || bundleIdOf(app) !== X.cfg.bundleId) fail(`${app} is not a build of ${X.cfg.bundleId}.`);

  // A build older than the last commit that touched a native input probably predates that change.
  const inputs = (X.cfg.nativeInputs || []).filter((p) => existsSync(join(root, p)));
  const lastNative = inputs.length ? Number(tryRun("git", ["-C", root, "log", "-1", "--format=%ct", "--", ...inputs]) || 0) * 1000 : 0;
  const dirty = inputs.length ? tryRun("git", ["-C", root, "status", "--porcelain", "--", ...inputs]) || "" : "";
  if (!opts.force && lastNative > appTime(app))
    fail(`The build (${day(appTime(app))}) is older than the last commit to a native input (${day(lastNative)}). Rebuild, or pass --force if you know it matches.`);
  if (!opts.force && dirty) fail(`Native inputs have uncommitted changes:\n${dirty}\nCommit them first, or pass --force if the build includes them.`);

  mkdirSync(buildsDir(), { recursive: true });
  const fpFile = join(X.store, `.fingerprint-${process.pid}.json`);
  const hash = fingerprintOf(root, fpFile);
  if (!hash) fail("Cannot compute the native fingerprint. Are the dependencies installed in this checkout?");
  const dir = join(buildsDir(), hash);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  run("cp", ["-R", "-p", app, dir]);
  renameSync(fpFile, join(dir, "fingerprint.json"));
  const meta = {
    hash, from: app, checkout: root,
    branch: tryRun("git", ["-C", root, "branch", "--show-current"]) || "(detached)",
    commit: run("git", ["-C", root, "rev-parse", "--short", "HEAD"]),
    builtAtMs: appTime(app), savedAt: new Date().toISOString(),
  };
  writeFileSync(join(dir, "meta.json"), JSON.stringify(meta, null, 2) + "\n");
  console.log(`Saved ${app} as the verified build for fingerprint ${short(hash)} (${meta.branch} @ ${meta.commit}).`);

  // Keep the newest builds, the one just saved, and every build a task or the template still uses.
  const keep = X.cfg.keepBuilds || 5;
  const inUse = new Set([hash, templateMeta().buildHash, ...taskStates().map((s) => s.buildHash)].filter(Boolean));
  for (const old of savedBuilds().slice(keep)) {
    if (inUse.has(old.hash)) continue;
    rmSync(old.dir, { recursive: true, force: true });
    console.log(`Deleted the old saved build ${short(old.hash)} (saved ${old.meta.savedAt.slice(0, 10)}).`);
  }
}

// Installs the saved build that matches the worktree now, for example after a rebase or a native build.
function installBuild() {
  const root = worktreeRoot(opts.worktree);
  const s = readState(root);
  const hash = fingerprintOf(root);
  const match = savedBuild(hash);
  if (!match) fail(`No saved build matches fingerprint ${short(hash)}. Build natively in this worktree, then run save-build.`);
  const sim = byUdid(s.udid) || fail(`The task simulator ${s.simulator} (${s.udid}) is missing.`);
  bootAndWait(sim);
  run("xcrun", ["simctl", "install", sim.udid, match.app]);
  s.buildHash = hash;
  writeState(root, s);
  console.log(`Installed the verified build ${short(hash)} on ${sim.name}. Relaunch the app so it loads the new build.`);
}

function stop() {
  const root = worktreeRoot(opts.worktree);
  const s = readState(root);
  const pid = listener(s.port);
  if (pid) {
    const serves = servedRoot(pid);
    if (serves && serves !== root) fail(`Port ${s.port} serves ${serves}, not this worktree. Not touching it.`);
    process.kill(Number(pid), "SIGINT");
    console.log(`Sent SIGINT to Metro PID ${pid} on port ${s.port}.`);
  } else console.log(`No Metro on port ${s.port}.`);
  if (s.udid && !shutsDownOnStop(s)) console.log(`Left ${s.simulator} running: it was running when the lane took it.`);
  else if (s.udid && tryRun("xcrun", ["simctl", "shutdown", s.udid]) !== null) console.log(`Shut down ${s.simulator}.`);
}

function deleteSimulator(udid, name) {
  tryRun("xcrun", ["simctl", "shutdown", udid]);
  run("xcrun", ["simctl", "delete", udid]);
  console.log(`Deleted simulator ${name} (${udid}).`);
}

function remove() {
  const root = worktreeRoot(opts.worktree);
  if (root === REPO) fail("Refusing to remove the main checkout.");
  const s = readState(root);
  // A worktree that prepare --worktree adopted is not the lane's to delete: remove only releases it.
  const adopted = s.createdWorktree === false;
  if (listener(s.port)) fail(`Metro still runs on port ${s.port}. Run stop first.`);
  if (!adopted && run("git", ["-C", root, "status", "--porcelain"])) fail("The worktree has uncommitted changes. Commit or discard them first.");
  if (s.createdSimulator && s.udid && leases().some((lease) => lease.udid.toLowerCase() === s.udid.toLowerCase()))
    fail(`${s.simulator} is still leased by a Metro session. Run stop first.`);
  if (adopted) {
    rmSync(stateFile(root), { force: true });
    console.log(`Released lane ${s.task}: its port is free again. The worktree ${root} and its branch stay as they are.`);
  } else {
    run("git", ["-C", REPO, "worktree", "remove", root]);
    console.log(`Removed worktree ${root}. Branch ${s.branch} is kept; delete it after its PR merges.`);
  }
  // Only a simulator that prepare created for this task; never one the engineer named.
  if (s.createdSimulator && byUdid(s.udid)) deleteSimulator(s.udid, s.simulator);
  else if (s.udid && byUdid(s.udid)) console.log(`Kept ${s.simulator}: the user named it for this lane.`);
  rmSync(s.log, { force: true });
}

// Leftovers: task simulators with no task, tasks whose folder was deleted by hand, dead leases.
function leftovers() {
  const states = taskStates();
  const known = new Set(states.map((s) => s.udid).filter(Boolean));
  const leased = new Set(leases().map((lease) => lease.udid));
  const orphanSims = devices().filter((d) => d.name.startsWith(X.simPrefix) && d.name !== X.templateName && !known.has(d.udid) && !leased.has(d.udid));
  const missing = states.filter((s) => !s.present);
  const staleLeases = leases().filter((lease) => !existsSync(lease.root) || (!listener(lease.port) && !pidAlive(lease.ownerPid)));
  return { states, orphanSims, missing, staleLeases };
}

function list() {
  const { states, orphanSims, missing, staleLeases } = leftovers();
  if (!states.length) console.log("No task worktrees.");
  for (const s of states.filter((x) => x.present)) {
    const pid = listener(s.port);
    const sim = byUdid(s.udid);
    const dirty = run("git", ["-C", s.path, "status", "--porcelain"]).split("\n").filter(Boolean).length;
    console.log(`${s.task}${s.createdWorktree === false ? " (adopted worktree)" : ""}\n  ${s.path} (${run("git", ["-C", s.path, "branch", "--show-current"])}), ${dirty} uncommitted`);
    console.log(`  Metro ${s.port}: ${pid ? `running (PID ${pid})` : "stopped"}; simulator ${sim ? `${sim.name} ${sim.state}${s.createdSimulator === false ? ", named by the user" : ""}` : "missing"}; dev build ${s.buildHash ? `verified ${short(s.buildHash)}` : "unverified"}`);
  }
  const t = byName(X.templateName);
  console.log(`\nTemplate: ${t ? `${t.state}. ${loginAgeNote()}` : "none"}`);
  const builds = savedBuilds();
  console.log(`Saved builds: ${builds.length ? builds.map((b) => `${short(b.hash)} (${b.meta.branch})`).join(", ") : "none (run save-build after a native build)"}`);
  if (!orphanSims.length && !missing.length && !staleLeases.length) return console.log("\nNothing to prune.");
  console.log("\nprune would clean:");
  for (const d of orphanSims) console.log(`  simulator ${d.name} (${d.udid}): no task uses it`);
  for (const s of missing) console.log(`  task ${s.task}: folder ${s.path} is gone${s.createdSimulator && byUdid(s.udid) ? `; its simulator ${s.simulator} too` : ""}`);
  for (const l of staleLeases) console.log(`  stale lease on port ${l.port} (${l.root}): only reported; the tool that wrote it must release it`);
}

function prune() {
  const { orphanSims, missing, staleLeases } = leftovers();
  if (!orphanSims.length && !missing.length) {
    console.log("Nothing to prune.");
  } else if (!opts.yes) {
    for (const d of orphanSims) console.log(`Would delete simulator ${d.name} (${d.udid}).`);
    for (const s of missing) console.log(`Would forget task ${s.task} (folder ${s.path} is gone)${s.createdSimulator && byUdid(s.udid) ? ` and delete ${s.simulator}` : ""}. Branch ${s.branch} stays.`);
    console.log("Run prune --yes to do it.");
  } else {
    for (const d of orphanSims) deleteSimulator(d.udid, d.name);
    for (const s of missing) {
      if (s.createdSimulator && byUdid(s.udid)) deleteSimulator(s.udid, s.simulator);
      rmSync(s.log, { force: true });
    }
    if (missing.length) { run("git", ["-C", REPO, "worktree", "prune"]); console.log(`Forgot ${missing.length} task(s) with a missing folder (git worktree prune). Their branches stay.`); }
  }
  // Lease files belong to other tools; report them, never edit them here.
  for (const l of staleLeases) console.log(`Stale lease on port ${l.port} (${l.root}) in another tool's registry: release it with that tool.`);
}

// The login template: one simulator that the engineer logs in on once. prepare clones it while it
// is shut down, so "--seal" (shut down) is the step that makes it usable.
function template() {
  let sim = byName(X.templateName);
  const meta = templateMeta();
  if (opts.status) {
    if (!sim) return console.log(`No ${X.templateName}. Run template to create it.`);
    const app = installedOn(sim.udid);
    console.log(`${X.templateName} (${sim.udid}) is ${sim.state}.`);
    console.log(`Dev build: ${app ? `installed ${day(appTime(app))}, ${meta.buildHash ? `verified ${short(meta.buildHash)}` : "unverified"}` : "not installed"}.`);
    console.log(loginAgeNote());
    return console.log(sim.state === "Shutdown" ? "New tasks clone it." : "New tasks cannot clone it until template --seal.");
  }
  if (opts.seal) {
    if (!sim) fail(`No ${X.templateName}. Run template first.`);
    if (sim.state !== "Shutdown") run("xcrun", ["simctl", "shutdown", sim.udid]);
    writeTemplateMeta({ ...meta, udid: sim.udid, sealedAt: new Date().toISOString() });
    return console.log(`Sealed ${X.templateName}. New tasks clone it, with its login.`);
  }
  if (!sim) {
    sim = byUdid(createSimulator(X.templateName));
    console.log(`Created ${X.templateName} (${sim.udid}).`);
  }
  // The template follows the main checkout's native fingerprint.
  console.log("Computing the main checkout's iOS native fingerprint...");
  const build = ensureDevBuild(sim, fingerprintOf(REPO), meta.udid === sim.udid ? meta.buildHash : null);
  writeTemplateMeta({ ...meta, udid: sim.udid, buildHash: build.hash });
  console.log(`Dev build: ${build.message}.`);
  // Show the window, so the engineer can log in by hand.
  tryRun("open", ["-a", "Simulator", "--args", "-CurrentDeviceUDID", sim.udid]);
  const defaultPort = X.cfg.reservedPorts?.[0];
  const port = Number(opts.port) || (defaultPort && listener(defaultPort) ? defaultPort : null);
  if (port && !listener(port)) fail(`No Metro listens on port ${port}. Start one, or pass --port of a running one.`);
  if (port && openDevClient(sim.udid, port)) console.log(`Opened the dev build against Metro on port ${port}.`);
  else console.log("No Metro to open the dev build against. Start one, then run template --port <port>.");
  console.log(`\nLog in on ${X.templateName} (or check that it is still logged in), then run: template --seal`);
}

function builds() {
  const saved = savedBuilds();
  console.log("Verified (saved with their fingerprint):");
  if (!saved.length) console.log("  none: run save-build after a native build");
  for (const b of saved) console.log(`  ${short(b.hash)}  built ${day(b.meta.builtAtMs)}  ${b.meta.branch} @ ${b.meta.commit}  ${b.app}`);
  console.log("Unverified copies on disk:");
  for (const b of findDevBuilds()) console.log(`  ${day(b.mtime)}  ${b.from}  ${b.app}`);
}

const withConfig = (fn) => () => { needConfig(); return fn(); };
const commands = {
  setup, config: showConfig,
  prepare: withConfig(prepare), metro: withConfig(metro), status: withConfig(status), list: withConfig(list), prune: withConfig(prune),
  "native-check": withConfig(nativeCheck), "save-build": withConfig(saveBuild), "install-build": withConfig(installBuild),
  stop: withConfig(stop), remove: withConfig(remove), "dev-builds": withConfig(builds), template: withConfig(template),
};
const command = commands[opts.command] || (() => fail(`Use one of: ${Object.keys(commands).join(", ")}`));
await command();
