// Unit tests for the pure helpers in scripts/lib/config.mjs. Run: node --test
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  derive, expand, expoCommandFor, installCommandFor, mergeConfig, missingKeys, packageManagerFrom, pickDeviceType, prefixFrom,
} from "../scripts/lib/config.mjs";

test("packageManagerFrom picks the manager of the lockfile, npm when none", () => {
  assert.equal(packageManagerFrom(["pnpm-lock.yaml", "package.json"]), "pnpm");
  assert.equal(packageManagerFrom(["yarn.lock"]), "yarn");
  assert.equal(packageManagerFrom(["bun.lock"]), "bun");
  assert.equal(packageManagerFrom(["bun.lockb"]), "bun");
  assert.equal(packageManagerFrom(["package-lock.json"]), "npm");
  assert.equal(packageManagerFrom(["package.json"]), "npm");
});

test("installCommandFor installs exactly the lockfile", () => {
  assert.deepEqual(installCommandFor("pnpm", []), ["pnpm", "install", "--frozen-lockfile"]);
  assert.deepEqual(installCommandFor("bun", []), ["bun", "install", "--frozen-lockfile"]);
  assert.deepEqual(installCommandFor("yarn", [".yarnrc.yml"]), ["yarn", "install", "--immutable"]);
  assert.deepEqual(installCommandFor("yarn", []), ["yarn", "install", "--frozen-lockfile"]);
  assert.deepEqual(installCommandFor("npm", []), ["npm", "ci"]);
});

test("expoCommandFor runs the project's own expo CLI", () => {
  assert.deepEqual(expoCommandFor("pnpm"), ["pnpm", "exec", "expo"]);
  assert.deepEqual(expoCommandFor("yarn"), ["yarn", "expo"]);
  assert.deepEqual(expoCommandFor("bun"), ["bunx", "expo"]);
  assert.deepEqual(expoCommandFor("npm"), ["npx", "expo"]);
});

const iphone = (n, suffix = "") => ({ name: `iPhone ${n}${suffix}`, identifier: `id.iPhone-${n}${suffix.replace(/ /g, "-")}` });
test("pickDeviceType takes the newest plain iPhone of the newest runtime", () => {
  const runtimes = [
    { platform: "iOS", version: "18.6", supportedDeviceTypes: [iphone(16), iphone(16, " Pro")] },
    { platform: "iOS", version: "26.5", supportedDeviceTypes: [iphone(16), iphone(17, " Pro Max"), iphone(17), iphone(9)] },
    { platform: "watchOS", version: "30.0", supportedDeviceTypes: [] },
  ];
  assert.deepEqual(pickDeviceType(runtimes), { identifier: "id.iPhone-17", name: "iPhone 17" });
});

test("pickDeviceType falls back to any iPhone, then to null", () => {
  assert.deepEqual(pickDeviceType([{ platform: "iOS", version: "26.0", supportedDeviceTypes: [iphone(17, " Pro")] }]),
    { identifier: "id.iPhone-17-Pro", name: "iPhone 17 Pro" });
  assert.equal(pickDeviceType([]), null);
  assert.equal(pickDeviceType([{ platform: "iOS", version: "26.0", isAvailable: false, supportedDeviceTypes: [iphone(17)] }]), null);
});

test("prefixFrom keeps letters, digits and spaces", () => {
  assert.equal(prefixFrom("Shop"), "Shop");
  assert.equal(prefixFrom("My App!"), "My App");
  assert.equal(prefixFrom("@scope/app"), "scopeapp");
  assert.equal(prefixFrom(""), "RN");
  assert.equal(prefixFrom(undefined), "RN");
});

test("mergeConfig lets later layers win and skips empty ones", () => {
  assert.deepEqual(mergeConfig({ a: 1, b: 1 }, null, { b: 2 }), { a: 1, b: 2 });
});

test("expand fills {uid} and {home}", () => {
  assert.equal(expand("/tmp/x-{uid}.json"), `/tmp/x-${process.getuid()}.json`);
  assert.ok(!expand("{home}/.cache").includes("{home}"));
});

test("missingKeys lists required keys that are null or absent", () => {
  assert.deepEqual(missingKeys({ appDir: "", bundleId: null }).slice(0, 2), ["bundleId", "packageManager"]);
});

test("derive builds the names every command uses", () => {
  const x = derive("/code/Shop", {
    appDir: "apps/mobile", simulatorPrefix: "Shop", deviceName: "iPhone 17", buildStore: "{home}/.cache/s", leaseRegistries: ["/tmp/l-{uid}"],
  });
  assert.equal(x.worktreePath("cart"), "/code/Shop-cart");
  assert.equal(x.taskSimulatorName("cart"), "Shop iPhone 17 cart");
  assert.equal(x.templateName, "Shop iPhone 17 template");
  assert.equal(x.simPrefix, "Shop iPhone 17 ");
  assert.equal(x.taskLog("cart"), "/private/tmp/Shop-metro-cart.log");
  assert.deepEqual(x.leaseRegistries, [`/tmp/l-${process.getuid()}`]);
  assert.ok(!x.store.includes("{home}"));
});
