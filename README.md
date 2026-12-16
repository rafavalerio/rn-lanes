<p align="center">
  <img src="assets/banner.jpg" alt="rn-lanes: parallel lanes for Expo and React Native apps" width="100%">
</p>

**One lane per task.** A [Claude Code](https://docs.claude.com/en/docs/claude-code) skill that
runs several tasks of an Expo / React Native app in parallel. Each task runs in its own lane, and
lanes never collide.

rn-lanes is a community project. It is not made or endorsed by Expo or Meta.

A lane is:

- **Its own git worktree:** a sibling folder `../<repo>-<task>` on a new branch, with its own
  `node_modules`.
- **Its own Metro port:** from 8082 up. It is reserved from `prepare` to `remove`, so parallel
  tasks never share one.
- **Its own iOS simulator, already logged in:** a clone of a "login template" simulator. You log in
  once on the template, and every clone carries the login in its Keychain.
- **A verified dev build:** builds are labelled with the iOS native fingerprint of the code that
  built them (`@expo/fingerprint`). A task gets the build whose label matches its branch, so you
  rebuild only when the native code really changes.

## Requirements

- macOS with Xcode and an iOS simulator runtime
- git and Node 20 or later
- an Expo app that uses a development build (`expo-dev-client`)
- npm, pnpm, yarn or bun (detected from the lockfile)

## Install

rn-lanes is a Claude Code plugin. This repo is also its marketplace. In a terminal:

```bash
claude plugin marketplace add rafavalerio/rn-lanes
claude plugin install rn-lanes@rn-lanes
```

Or inside Claude Code: `/plugin marketplace add rafavalerio/rn-lanes`, then
`/plugin install rn-lanes@rn-lanes`.

Then ask Claude Code to "work on <task> in a lane", or type `/rn-lanes <task>`.

**Updates.** Auto-update is off by default for third-party marketplaces. Turn it on in `/plugin`
(Marketplaces tab), or update by hand:

```bash
claude plugin marketplace update rn-lanes
claude plugin update rn-lanes@rn-lanes
```

## First run in a repo: setup

The first time, the skill runs `setup`. Setup detects the repo's settings, shows them to you, asks
about the unsure ones, and saves them in `~/.config/rn-lanes/projects.json`, keyed by the
repo path. You can also run it by hand from a clone of this repo:

```bash
node scripts/task.mjs setup --repo <your app repo>            # show what it detected
node scripts/task.mjs setup --repo <your app repo> --write    # save it
```

A team can commit the same keys in `<repo>/.rn-lanes.json`. Personal values win.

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

## Commands

All commands: `node scripts/task.mjs <command>`, run from the main checkout or a task worktree.

| Command | What it does |
| --- | --- |
| `setup [--write] [--set k=v]` | detect, show and save the repo's settings |
| `config` | print the saved settings |
| `prepare --task <slug> [--branch <b>]` | create the worktree, install, create the simulator, install a dev build |
| `metro --worktree <path>` | start Metro on the task's port and connect the task's simulator |
| `status` / `list` | one task / every task, the template, saved builds, leftovers |
| `native-check` | compare the branch's native fingerprint with the installed build |
| `save-build` | label a native build with its fingerprint and keep it |
| `install-build` | install the saved build that matches the branch now |
| `template` / `template --seal` | make the login template / shut it down so it can be cloned |
| `stop` / `remove` | stop Metro and the simulator / delete the worktree and its simulator |
| `prune [--yes]` | delete simulators with no task, forget tasks whose folder is gone |

## Develop

Install your clone as a local marketplace. Claude Code then loads the plugin straight from your
folder, so edits apply after `/reload-plugins` or in a new session:

```bash
claude plugin marketplace add /path/to/your/rn-lanes
claude plugin install rn-lanes@rn-lanes
```

Check the plugin and run the tests:

```bash
claude plugin validate . --strict
node --test
```

## Limits

- iOS only. Android emulators are not handled yet.
- The login template works for apps that keep their login in the Keychain. A login that the
  server ends ends for every clone.

## Licence

MIT. See [LICENSE](LICENSE).
