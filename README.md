<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/banner-dark.jpg">
    <img src="assets/banner-light.jpg" alt="rn-lanes: parallel lanes for Expo and React Native apps" width="100%">
  </picture>
</p>

<p align="center">
  <b>Run several tasks of one Expo / React Native app at the same time, without collisions.</b>
</p>

---

## What it does

rn-lanes is a Claude Code skill for Expo and React Native apps. It runs each task in an isolated
**lane**, so several tasks can run at the same time on one Mac.

Parallel tasks normally share one Metro server, one simulator, one login and one dev build. A
change on one branch then reloads the app of another, and each new simulator starts logged out.
A lane separates all four:

| | Each lane gets | Result |
| --- | --- | --- |
| 🌳 | **Its own git worktree:** a sibling folder `../<repo>-<task>` on a new branch, with its own `node_modules` | branches never share files |
| 🔌 | **Its own Metro port**, from 8082 up, reserved until the lane is removed | servers never clash |
| 📱 | **Its own iOS simulator, already logged in**, cloned from a template you log in to once | no login for a new task |
| ✅ | **A verified dev build**, matched to the branch by its native fingerprint | a rebuild only when native code changes |

For each task, Claude:

1. Reuses what fits: a lane from earlier, the worktree it already works in, or a branch that
   exists. Otherwise it creates the worktree and branch, installs dependencies and links your
   local `.env` files.
2. Reserves a Metro port and clones the logged-in simulator.
3. Installs the saved dev build that matches the branch's native code, or warns that none matches.
4. Starts Metro and opens the app on the lane's simulator.
5. Does the task. A cheaper subagent watches the Metro log and reports errors.
6. Removes the worktree and simulator when you say so.

Your main checkout, its Metro and your own simulator are left alone unless you ask Claude to use
them. Name a simulator and the lane uses it instead of a new one; removing the lane keeps it.

## Requirements

- macOS with Xcode and an iOS simulator runtime
- git and Node 20 or later
- An Expo app that uses a development build (`expo-dev-client`)
- npm, pnpm, yarn or bun (detected from the lockfile)

## Install

In a terminal:

```bash
claude plugin marketplace add rafavalerio/rn-lanes
claude plugin install rn-lanes@rn-lanes
```

Or inside Claude Code: `/plugin marketplace add rafavalerio/rn-lanes`, then
`/plugin install rn-lanes@rn-lanes`.

**Updates.** Auto-update is off by default for third-party marketplaces. Turn it on in `/plugin`
(Marketplaces tab), or update by hand:

```bash
claude plugin marketplace update rn-lanes
claude plugin update rn-lanes@rn-lanes
```

## Use it

Ask Claude Code in your app's repo:

> Work on issue 123 in a lane.

> Fix the login button colour in a lane, and the settings crash in another.

> Run this worktree's app on its own simulator.

> Review the `feat/cart` branch in a lane, on my iPhone 16 simulator.

Or type `/rn-lanes <issue number, URL or description>`.

Claude prepares the lane, starts Metro, opens the app on the lane's simulator, does the work and
reports back. It removes the lane only when you say so.

### The first time in a repo

1. **Setup.** Claude detects your app's settings (app folder, bundle ID, package manager, base
   branch, simulator model), shows them, and asks about anything unsure. They are saved once, in
   `~/.config/rn-lanes/projects.json`.
2. **Login template.** Claude opens a template simulator. You log in to your app by hand, then
   Claude shuts it down ("seals" it). Every lane's simulator is a clone of it, so it starts logged
   in. Claude never types your credentials.
3. **First dev build.** Lanes need a saved dev build. If there is none yet, Claude can build one
   locally (`expo run:ios` on a temporary simulator) and save it. No cloud build is needed.

After that, a new lane takes as long as a `git worktree add` and a dependency install.

## How dev builds are verified

A dev build only works with the native code it was built from. rn-lanes labels every saved build
with the iOS **native fingerprint** of that code, from
[`@expo/fingerprint`](https://docs.expo.dev/versions/latest/sdk/fingerprint/): a hash of the
native dependencies, config plugins and app config.

```mermaid
flowchart LR
  A[New lane] --> B{A saved build with<br>the same fingerprint?}
  B -- yes --> C[Install it: verified]
  B -- no --> D[Install the newest build on disk:<br>UNVERIFIED, with a warning]
  D --> E[Build once, save it]
  E --> C
```

- A JS-only change keeps the fingerprint, so the saved build fits.
- A native change (a new native package, a config plugin, a patch) changes it, and Claude tells
  you a build is due.
- Version bumps and files that a build writes do not count, so they do not trigger rebuilds.

Builds live in `~/.cache/rn-lanes/<bundle id>/`. The newest 5 stay, plus every build in use.

## Configuration

Setup detects everything. To change a value later, ask Claude, or run
`setup --write --set key=value`. A team can commit shared values in `<repo>/.rn-lanes.json`;
personal values win.

<details>
<summary>All settings</summary>

| Key | Detected from | Meaning |
| --- | --- | --- |
| `appDir` | the folder with `app.json` / `app.config.*` and `expo` in `package.json` | the Expo app, relative to the repo root |
| `bundleId` | `expo config` (`ios.bundleIdentifier`) | identifies the app on the simulator |
| `packageManager`, `installCommand` | the lockfile | how a worktree installs its dependencies |
| `baseRef` | `origin/HEAD` | the ref new task branches start from |
| `simulatorPrefix`, `deviceType`, `deviceName` | the app name, the newest plain iPhone | simulator names: `<prefix> <device> <task>` and `<prefix> <device> template` |
| `linkFiles` | gitignored `.env*` files in the root and app folder | files symlinked into each worktree |
| `firstPort`, `reservedPorts` | defaults 8082 and [8081] | the Metro port range |
| `leaseRegistries` | none | lease files of other tools that start Metro servers; their ports count as taken |
| `nativeInputs` | the app config, `package.json`, lockfile, `patches` | paths whose last commit dates a build check |
| `fingerprintIgnore` | none | extra paths the fingerprint ignores |
| `buildStore` | `~/.cache/rn-lanes/<bundle id>` | where verified builds are kept |
| `loginWarnDays` | 7 | warn when the template login is older; `null` turns it off |

</details>

## Commands

Claude runs these for you. You can also run them yourself from a clone of this repo, inside your
app's main checkout or one of its lanes: `node scripts/task.mjs <command>`.

<details>
<summary>All commands</summary>

| Command | What it does |
| --- | --- |
| `setup [--write] [--set key=value]` | detect, show and save the repo's settings |
| `config` | print the saved settings |
| `prepare --task <slug> [--branch <b>] [--base <ref>]` | create the worktree (on a new or an existing branch), install, create the simulator, install a dev build |
| `prepare --worktree <path> [--task <slug>]` | make an existing worktree a lane, as it is; on a lane, `--simulator <name>` switches its simulator |
| `metro [--worktree <path>] [--clear]` | start Metro on the lane's port and connect the lane's simulator |
| `status` / `list` | one lane / every lane, the template, saved builds, leftovers |
| `native-check` | compare the branch's native fingerprint with the installed build |
| `save-build [--force]` | label the newest native build with its fingerprint and keep it |
| `install-build` | install the saved build that matches the branch now |
| `dev-builds` | list saved builds, then unverified copies on disk |
| `template [--port <p>]` / `--seal` / `--status` | open the login template / seal it / show its state |
| `stop` / `remove` | stop Metro and the simulator / delete the worktree and its simulator (an adopted worktree stays: the lane is only released) |
| `prune [--yes]` | delete simulators with no lane, forget lanes whose folder is gone |

</details>

## Limits

- iOS only. Android emulators are not handled yet.
- The login template works for apps that keep their login in the Keychain (for example with
  `expo-secure-store`). If the server ends that session, it ends for every clone, and you log in
  on the template again.

## Contribute

Install your clone as a local marketplace. Claude Code then loads the plugin straight from your
folder, so your edits apply after `/reload-plugins`:

```bash
claude plugin marketplace add /path/to/your/rn-lanes
claude plugin install rn-lanes@rn-lanes
```

Check the plugin and run the tests:

```bash
claude plugin validate . --strict
node --test
```

## Licence

MIT. See [LICENSE](LICENSE).

rn-lanes is a community project. It is not made or endorsed by Expo or Meta.
