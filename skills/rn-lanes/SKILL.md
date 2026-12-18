---
name: rn-lanes
description: Work on a task in an Expo / React Native app (an issue, a ticket or a plain description) in its own git worktree, with its own Metro port, its own iOS simulator that starts logged in, and a dev build verified against the branch's native code, so several tasks run in parallel with the main checkout without interference. Reuses what exists: a lane from earlier, a worktree the session or the user already has, an existing branch, or a simulator the user names. Use when the user asks to "work on X in a worktree" or "in a lane", "run this in parallel", to continue or resume a lane, to run the app from this worktree on its own simulator, or invokes /rn-lanes.
argument-hint: "<issue number, URL or task description> [--branch <name>] [--worktree <path>] [--simulator <name>]"
allowed-tools: Bash(node "${CLAUDE_PLUGIN_ROOT}/scripts/task.mjs" *)
---

# rn-lanes: one lane per Expo / React Native task

A lane is one task's own git worktree, Metro port, iOS simulator and verified dev build. Lanes run
in parallel with each other and with the main checkout, and never collide.

You are the lead session. You own the worktree, the code, the Metro process and the simulator. A
cheaper subagent reads the Metro log for you. The main checkout, its Metro (port 8081 by default)
and the simulator it uses belong to the engineer: leave them alone unless the engineer asks you, in
this conversation, to use them. When they do, use what they named and nothing more.

Reuse before you create. A new lane costs a worktree, an install and a simulator, so make one only
when nothing that exists fits the task (see "Pick the lane").

`TASK` = `node "${CLAUDE_PLUGIN_ROOT}/scripts/task.mjs"`

This is shorthand for this file. Write the full command, with the quotes, in every Bash call:
the path may contain spaces, and zsh does not word-split a `$VAR`, so a shell variable that holds
`node <path>` fails. Run `TASK` from the main
checkout or from a task worktree; it finds the main checkout through git.

Requirements: macOS with Xcode and an iOS simulator runtime, git, Node 20 or later, and an Expo
app that uses a development build (`expo-dev-client`).

## Isolation rules

| Shared thing | How it stays apart |
| --- | --- |
| Source files | A worktree in a sibling folder `../<repo>-<task>`, on a new branch from the base (`origin/main` or the repo's default), or on an existing branch. Or a worktree that already exists, adopted as it is. |
| Dependencies | The project's install command in the worktree. pnpm and bun link from a shared store, so they are fast. |
| Local files (`.env`) | Symlinks to the main checkout's files (`linkFiles` in the settings). Never copies. |
| Metro | Its own port from 8082 up. `prepare` reserves it until `remove`, so parallel runs never share a port. |
| Simulator | A new simulator for this task only, `<prefix> <device> <task>`. It is a clone of the login template (see below), so it starts logged in. `remove` deletes it. Or a simulator the user names, which `remove` keeps. |
| Dev build | Reused, never rebuilt by default. It is verified when its native fingerprint matches the worktree. See "Dev builds" below. |

Every command that edits, builds or runs code runs with the worktree as its working directory.
Use absolute worktree paths in Read, Edit and Write. In a lane, a path into the main checkout is a bug.

## Step 0 - Setup (once per repo)

Run `$TASK config`. If it says "No settings", do the setup with the engineer:

1. Run `$TASK setup`. It detects the app folder, bundle ID, package manager, base branch, device,
   `.env` files and native inputs, and prints them with a list of points to confirm.
2. Show the engineer the values and the points, in plain words. Ask only about what is unsure or
   is a choice: the simulator name prefix, the files to link, the app folder when there are
   several. If the bundle ID is missing, offer to add `ios.bundleIdentifier` to the app config
   and commit it (with the engineer's yes and their chosen value), then run setup again. Never
   only `--set` it: the first native build would write a different one into the app config.
   Ask also whether another tool in this repo starts Metro servers with a lease file
   (`leaseRegistries`), and whether extra folders count as native inputs (for example a local
   config-plugins folder).
3. Save: `$TASK setup --write --set key=value ...`. Values are JSON when they parse as JSON, for
   example `--set 'linkFiles=["apps/mobile/.env"]'`. The settings go to the engineer's personal
   file (`~/.config/rn-lanes/projects.json`), keyed by the repo path. A team can commit the
   same keys in `<repo>/.rn-lanes.json` instead; the personal file wins.

Then run `$TASK dev-builds`. With no saved build, offer the local build first (see "Dev builds"):
the login template and every lane need one. Then offer to create the login template (see "The
login template"). An app with no login can skip the template: lanes then use fresh simulators.

## Step 1 - Understand the task and pick the lane

- Issue number or URL: `gh issue view <n> --comments` from the main checkout. Read the linked
  parent issues and design documents.

### Pick the lane

Run `$TASK list` first, then take the first case that fits:

1. **A lane for this task exists** (the user names it, its worktree or its branch, or a lane's
   task or branch matches the task): resume it. See "Resume a lane".
2. **The session already runs in a worktree that is not a lane** (`git rev-parse --git-dir`
   contains `/worktrees/`), or the user names one: adopt it, with its branch and files as they
   are: `$TASK prepare --worktree <path>`. Do not make a second worktree next to it.
3. **The branch exists** (a PR to review, a pushed branch, a teammate's branch): a new lane on
   that branch: `$TASK prepare --task <slug> --branch <branch>`. If the branch is checked out in
   another worktree, `prepare` names it: adopt that worktree instead.
4. **Nothing fits**: a new lane on a new branch.

Say in one line which case you chose and why. In cases 3 and 4, pick a kebab-case task slug, and
the branch name with the repo's own rules (read its `CLAUDE.md`, `AGENTS.md` or contributing
guide). Confirm slug and branch with the user in one line.

The user asks to work in the main checkout itself: that is not a lane. Work there with their Metro
and simulator, as they ask, without `$TASK`.

### Resume a lane

1. `$TASK status --worktree <path>`.
2. Metro: if the line says it serves this worktree, keep it; Metro's output still goes to the
   lane's log. If it is not running, start it (Step 3).
3. If the branch moved since the lane was prepared (a pull, a rebase, the user's own commits),
   run the install in the worktree when the lockfile changed, then `$TASK native-check`.
4. Start a new Metro steward (Step 4): the one from an earlier session is gone.

## Step 2 - Prepare the lane

Run in the background, because the install can take minutes. One of:

```bash
$TASK prepare --task <slug> --branch <branch>   # a new worktree
$TASK prepare --worktree <path> [--task <slug>]  # adopt an existing worktree
```

A new worktree: `prepare` fetches the base and creates the worktree. When `--branch` names a branch
that exists, locally or on the remote, the worktree checks it out (a remote one gets a local branch
that tracks it); otherwise it creates a new branch from the base, with no upstream.

An adopted worktree keeps its branch, its files and its `node_modules`: `prepare` installs only
when `node_modules` is missing. The task slug defaults to the folder name. `remove` releases an
adopted lane and never deletes its worktree.

Then both reserve a port, link the missing local files, compute the native fingerprint, create the
task's simulator, boot it, install a dev build, and print a `STATE {...}` line. Several `prepare`
runs can go in parallel: a lock serialises the git steps and the port choice.

Add `--simulator "<name or udid>"` when the user names a simulator. A running one is fine when the
user names it: the app on it connects to this lane's Metro instead, and `stop` leaves it running.
`prepare` refuses the login template, a simulator another lane uses, and one leased by another
tool. `remove` never deletes a simulator the user named. To move an existing lane to another
simulator: `$TASK stop`, then `$TASK prepare --worktree <path> --simulator "<name>"`; the lane's
own previous simulator is deleted.

Tell the user three things from the output:
- `Simulator:`: a clone of the template (logged in) or a fresh device (log in by hand).
- The template's login age. A `WARNING` line means the login may have expired.
- `Dev build:`: verified (matches the fingerprint) or `UNVERIFIED`.

Keep `path`, `port`, `udid` and `log`. They are saved in the worktree's private git dir, so
`$TASK status --worktree <path>` prints them again at any time.

If prepare fails after the worktree exists, report the path. Do not delete it without a yes.

## Step 3 - Start Metro (lead session, background)

A subagent's background processes stop when its turn ends, so Metro belongs to you. Start it with
Bash `run_in_background: true`:

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/task.mjs" metro --worktree <path> > <log> 2>&1
```

`metro` starts the project's Expo CLI on the task's port from the worktree, boots the task's
simulator, opens the dev build through its dev-client link to that port, and checks that exactly
one app connected, on that simulator. Add `--clear` to reset Metro's cache.

On a fresh simulator (not a clone), iOS asks "Open in <app>?" the first time. Watch the simulator
and tap Open, or `metro` gives up after 120 s and stops Metro. A clone of the template already
answered it.

If `metro` says Metro already serves this worktree, keep that Metro: do not stop it to start
another.

Wait for the line `Connected one app target on port <port>` in the log (Monitor with an
until-loop on `grep -q`, not polling). If Metro exits, read the log tail and stop. Then run
`$TASK status --worktree <path>`: the Metro line must say it serves this worktree.

## The login template (share the login between simulators)

An app keeps its login token in the simulator's Keychain (for example through
`expo-secure-store`). `xcrun simctl clone` copies a whole simulator, Keychain and installed apps
included. So the user logs in once on one template simulator, `<prefix> <device> template`, and
every task simulator is a clone of it.

- `$TASK template --status`: does the template exist, is it shut down, its build, its login age.
- `$TASK template [--port <port>]`: creates the template if it is missing, boots it, installs the
  dev build, shows the Simulator window and opens the dev build against a running Metro (port
  8081 by default). The user logs in by hand. Never type the user's credentials.
- `$TASK template --seal`: shuts the template down and records the seal date. Only a shut-down
  template can be cloned, so run it as soon as the user says the login is done. `prepare`, `list`
  and `template --status` print the login age, with a warning after `loginWarnDays` (7 by
  default). The auth provider may end the session earlier or later, so the warning is a hint.

Run `template` when `prepare` reports a fresh device, when the user asks, or when clones start
logged out. A clone shares the template's auth client: signing out on one clone does not touch the
template, but a session that the server ends ends for all of them.

## Dev builds

A native build takes many minutes. A simulator build runs on any simulator of the same
architecture, so `prepare` never builds. It picks the build by the iOS native fingerprint
(`@expo/fingerprint`, from the project's own dependencies): a hash of everything that goes into the
native app (native dependencies, config plugins, the app config). The fingerprint ignores the
generated `ios/` and `android/` folders, the version fields, and files that a build writes into
`node_modules`, so a release bump or a past build does not change it.

- **Verified build.** `save-build` stores a build in the build store
  (`~/.cache/rn-lanes/<bundle id>/builds/<fingerprint>/`). `prepare` installs the saved
  build whose fingerprint equals the worktree's. The newest 5 stay, plus every build a task or the
  template uses.
- **Unverified fallback.** When no saved build matches, `prepare` installs the newest copy on disk
  (any simulator, Xcode DerivedData, a saved unverified copy) and says `UNVERIFIED`. Tell the
  user, and run `native-check` before you trust a visual or behaviour result.

After every native build (in the main checkout or a worktree), run:

```bash
$TASK save-build --worktree <checkout that built it>
```

It takes the newest DerivedData build of that checkout. It refuses a build that is older than the
last commit to a native input, or a checkout with uncommitted native changes. Use `--force` only
when the user confirms that the build matches: a wrong label makes every later result unreliable.

To build locally without touching the engineer's Metro or simulator: create a temporary simulator,
run `<expo cli> run:ios --no-bundler --device <its udid>` from the app folder in the background,
then `save-build`, then delete the temporary simulator.

The first native build of a project runs `expo prebuild`, which can change tracked files once: it
writes `ios.bundleIdentifier` into the app config when it is missing, and points the `ios` and
`android` scripts in `package.json` at `expo run:*`. `save-build` refuses a checkout with
uncommitted native changes, and those script lines count in the fingerprint. So after the first
build, run `git status`, show the engineer the diff, and offer to commit it. Then run `save-build`.

Other commands:
- `$TASK dev-builds`: verified builds with their branch and commit, then unverified copies.
- `$TASK install-build --worktree <path>`: installs the saved build that matches the worktree now,
  for example after a rebase. Relaunch the app afterwards.

## Step 4 - Start the Metro steward (cheaper subagent)

Spawn one `general-purpose` agent on a cheaper model (for example Sonnet) with this brief (fill in
the values):

> You are the Metro steward for worktree `<path>`, port `<port>`, simulator `<simulator>` (`<udid>`).
> Metro already runs; its output goes to `<log>`. Never start, stop or restart Metro, never edit
> files, never touch port 8081 or other simulators. When asked, read the new part of the log (track
> the line count you read last), and answer with: bundle status (built, failed, how long), errors
> and warnings with file:line and the first frames of each stack, and whether a reload happened
> after a given time. Quote log lines exactly; do not guess causes. Now read the full log and report
> the current state in five lines or fewer.

Keep its agent id. Ask it again with SendMessage ("anything new since my edit to X?", "why did
the bundle fail?") instead of reading the log yourself. Read the log yourself only to confirm a
finding you will act on.

## Step 5 - Drive the simulator

- Use the iOS Simulator tools with the task's udid on every call. Never act on a simulator
  without passing the udid.
- Reload after a change that Fast Refresh may miss, or ask the steward whether the reload line
  appeared.
- Run `$TASK native-check --worktree <path>` before you report a visual or behaviour result. It
  compares the worktree's fingerprint now with the installed build:
  - "matches": the result is valid.
  - `NATIVE CHANGE`: it lists the changed native sources. If a saved build matches, run
    `install-build`. If not, say so and ask before a native build. After the build, run `save-build`.
  - `UNVERIFIED`: the installed build has no recorded fingerprint. Report the result as
    unverified, with the native inputs it lists.

## Step 6 - Work, test, ship

Follow the repo's own instructions (`CLAUDE.md`, `AGENTS.md`) from the worktree:
- Unit tests and type checks run in the worktree.
- Commit and push only when the user asks.
- PR evidence: simulator screenshots from Step 5, test output.

## Step 7 - Clean up (only on the user's word)

1. `$TASK stop --worktree <path>`: stops this worktree's Metro (it checks that the port serves this
   worktree) and shuts its simulator down. A simulator the user named that was running when the
   lane took it stays running.
2. Tell the steward to stop (or stop messaging it).
3. `$TASK remove --worktree <path>`: removes the worktree and deletes the simulator that `prepare`
   created for it. It refuses uncommitted changes and keeps the branch. Delete the branch only
   after its PR merges, and only with a yes. For an adopted worktree, `remove` only releases the
   lane (its port, its record and the simulator `prepare` created): the worktree, its changes and
   its branch stay.

## When something is off

- `$TASK list` shows every task (port, Metro, simulator, dev build), the template's login age, the
  saved builds, and leftovers: task simulators that no task uses, tasks whose folder was deleted
  by hand, and dead leases in other tools' lease files.
- `$TASK prune` prints what it would delete. `$TASK prune --yes` deletes the leftover simulators
  and forgets the missing tasks (`git worktree prune`). Run `--yes` only on the user's word. It
  keeps branches and never edits other tools' lease files.
- The app on the simulator shows another checkout's code: Metro serves the wrong root. Check the
  `status` Metro line. Stop and ask; do not kill a process this skill did not start.
- Metro fails with "too many open files" or watcher errors: several Metro servers each watch the
  workspace. Report it; `watchman watch-del-all` affects the main checkout too, so ask first.
- `$TASK config` prints the saved settings. To change one: `$TASK setup --write --set key=value`.
