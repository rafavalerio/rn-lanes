// Unit tests for the pure helpers in scripts/lib/lane.mjs. Run: node --test
import assert from "node:assert/strict";
import { test } from "node:test";
import { branchWorktree, shutsDownOnStop, simulatorRefusal, taskSlugFor } from "../scripts/lib/lane.mjs";

test("taskSlugFor turns a worktree folder name into a task slug", () => {
  assert.equal(taskSlugFor("Shop-cart-badge", "Shop"), "cart-badge");
  assert.equal(taskSlugFor("brave_turing", "Shop"), "brave-turing");
  assert.equal(taskSlugFor("Fix Login!", "Shop"), "fix-login");
  assert.equal(taskSlugFor("Shop", "Shop"), "shop");
  assert.equal(taskSlugFor("---", "Shop"), null);
});

const PORCELAIN = [
  "worktree /code/Shop", "HEAD 1111111", "branch refs/heads/main", "",
  "worktree /code/Shop-cart", "HEAD 2222222", "branch refs/heads/feat/cart", "",
  "worktree /code/Shop-detached", "HEAD 3333333", "detached", "",
].join("\n");

test("branchWorktree finds the worktree that has a branch checked out", () => {
  assert.equal(branchWorktree(PORCELAIN, "feat/cart"), "/code/Shop-cart");
  assert.equal(branchWorktree(PORCELAIN, "main"), "/code/Shop");
  assert.equal(branchWorktree(PORCELAIN, "feat"), null);
  assert.equal(branchWorktree(PORCELAIN, "other"), null);
  assert.equal(branchWorktree("", "main"), null);
});

const sim = (state = "Shutdown") => ({ name: "iPhone 17", udid: "ABC-123", state });
test("simulatorRefusal allows a free simulator, booted or not", () => {
  const free = { templateName: "Shop iPhone 17 template", leased: new Set(), claimedBy: new Map() };
  assert.equal(simulatorRefusal(sim(), free), null);
  assert.equal(simulatorRefusal(sim("Booted"), free), null);
});

test("simulatorRefusal refuses the template, a leased simulator and another lane's simulator", () => {
  const base = { templateName: "Shop iPhone 17 template", leased: new Set(), claimedBy: new Map() };
  assert.match(simulatorRefusal({ ...sim(), name: "Shop iPhone 17 template" }, base), /login template/);
  assert.match(simulatorRefusal(sim(), { ...base, leased: new Set(["abc-123"]) }), /held by another session/);
  assert.match(simulatorRefusal(sim(), { ...base, claimedBy: new Map([["abc-123", "cart"]]) }), /lane cart uses it/);
  assert.match(simulatorRefusal(sim("Creating"), base), /is Creating/);
});

test("shutsDownOnStop leaves a simulator running that was running when the lane took it", () => {
  assert.equal(shutsDownOnStop({ createdSimulator: true }), true);
  assert.equal(shutsDownOnStop({ createdSimulator: false }), true);
  assert.equal(shutsDownOnStop({ createdSimulator: false, simulatorWasBooted: true }), false);
  assert.equal(shutsDownOnStop({}), true);
});
