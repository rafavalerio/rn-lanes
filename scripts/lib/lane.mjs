// Pure helpers for lanes (unit tested in test/lane.test.mjs).

// A task slug from a worktree folder name: "<repo>-cart-badge" gives "cart-badge".
export function taskSlugFor(folder, repoName) {
  const name = folder.startsWith(`${repoName}-`) ? folder.slice(repoName.length + 1) : folder;
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  return slug || null;
}

// The worktree that has `branch` checked out, from `git worktree list --porcelain`, or null.
export function branchWorktree(porcelain, branch) {
  for (const block of porcelain.split(/\n\s*\n/)) {
    const lines = block.split("\n");
    const path = lines.find((l) => l.startsWith("worktree "))?.slice("worktree ".length);
    if (path && lines.includes(`branch refs/heads/${branch}`)) return path;
  }
  return null;
}

// Why a simulator the engineer named cannot be a lane's, or null when it can. A booted simulator
// is allowed: the engineer named it, so they hand it over as it is.
// `leased`: lowercase udids in other tools' lease files. `claimedBy`: lowercase udid -> task of another lane.
export function simulatorRefusal(sim, { templateName, leased, claimedBy }) {
  const udid = sim.udid.toLowerCase();
  if (sim.name === templateName) return `${sim.name} is the login template. Lanes clone it; they never use it directly.`;
  if (leased.has(udid)) return `${sim.name} (${sim.udid}) is held by another session.`;
  if (claimedBy.has(udid)) return `${sim.name} (${sim.udid}) belongs to another lane: lane ${claimedBy.get(udid)} uses it.`;
  if (sim.state !== "Shutdown" && sim.state !== "Booted") return `${sim.name} (${sim.udid}) is ${sim.state}. Wait until it is shut down or booted.`;
  return null;
}

// stop shuts the lane's simulator down, except one the engineer named that was already running
// when the lane took it: that one goes back to the engineer as it was.
export function shutsDownOnStop(state) {
  return !!state.createdSimulator || !state.simulatorWasBooted;
}
