# Recipe Registry

## State today

`release/registry/root.json` is a placeholder. No key session has happened yet. No registry is public. Tried with test keys: `ceremony.ts start`, `ceremony.ts end`, `paper.sh` in the Recovery image of macOS 26 on a GitHub Mac, and a key in the Secure Enclave without the Touch ID rule. The Touch ID rule and a real start into macOS Recovery have not been tried yet.

| Works today with test keys | Blocked until the real root is on `main` of `ownmcp/ownmcp` |
| --- | --- |
| Tests in `release/registry/` | `check.yml`, `publish.yml`, and `refresh.yml` in `ownmcp-integrations/registry` (require matching `release/registry/root.json`) |
| Local drill with `scripts/release/registry-drill.ts` | Secrets in `registry-publish` and `registry-refresh` (set by `ceremony.ts start`) |
| `release/registry/ceremony.ts` (`start`, `end`), `paper.sh`, and `root.ts check` | First release |
| | `registry verify` in `.github/workflows/registry-state.yml` against `https://registry.ownmcp.dev/1/` |
| | `.github/workflows/registry-workflows.yml` (`ownmcp-integrations/registry` has no workflows yet) |
| | Installing a recipe from `https://registry.ownmcp.dev/1/` |

Build the desktop trust reader in `apps/desktop` before running the local drill:

```sh
cargo build --locked -p ownmcp-trust --example check
```

Run the drill from the repository root:

```sh
bun --no-install scripts/release/registry-drill.ts apps/desktop/target/debug/examples/check
```

`registry verify` and `.github/workflows/registry-workflows.yml` start by hand (`workflow_dispatch`) only. Daily schedules start at launch.

## What this folder contains

| Path | Role |
| --- | --- |
| `bytes.ts` | Builds `recipes.json` bytes with zero packages. |
| `candidate.ts` | Validates `registry.json` and `recipes/<id>/`, builds `recipes.json`, writes `summary.md`, and refuses broken rules by name. |
| `sign.ts` | Signs a release (`release`), signs a new `timestamp.json` (`renew`), and checks days until expiry (`expiry`). |
| `site.ts` | Defines the served layout (`1/metadata/`, `1/targets/`, `404.html`), verifies signatures and tree wholeness, enforces rising versions, and checks `timestamp.json` age (`age`). |
| `state.ts` | Reads the newest signed state across `https://registry.ownmcp.dev/1/` and branch `served` against reviewed roots (`newest`, `news`, `check-renew`, `check-deploy`, `left`). |
| `ceremony.ts` | Prepares a key session (`start`), signs with the Mac, and writes the signed roots (`end`). |
| `paper.sh` | Runs in macOS Recovery. Makes and reads the two papers, builds each root and the target list of the app updates, and signs them. |
| `touch-key.swift` | Makes a key in the Secure Enclave and signs with it after a touch. |
| `online.ts` | Makes the two online keys of the registry in memory and hands them to GitHub. |
| `root.ts` | Checks a root chain (`check`), refuses a root that does not need two of its three keys, joins signatures into a root, and detects unreviewed roots. |
| `root.json` | Placeholder for the signed `1.root.json` shipped in the app. |
| `workflows/` | Workflow templates `check.yml`, `publish.yml`, and `refresh.yml` for `ownmcp-integrations/registry`. |
| `*.test.ts`, `*.fixture.ts` | Tests, test-key fixtures, and stand-ins for the terminal and the Secure Enclave. |

Online metadata (`targets.json`, `snapshot.json`, `timestamp.json`) takes Unix seconds at signing time as its version. Root metadata (`N.root.json`) takes sequential integers starting at `1`. `recipes.json` has a 4,000,000-byte limit.

`OWNMCP_SHA` in `check.yml`, `publish.yml`, and `refresh.yml` pins the `ownmcp/ownmcp` commit that supplies the scripts. Every workflow in `ownmcp-integrations/registry` must name the same `OWNMCP_SHA`. Every run refuses another pin or a commit outside `main` of `ownmcp/ownmcp`.

A release rebuilds `served` from the metadata and target files verified by the newest reviewed root. It drops every other file. It writes all reviewed roots (`1.root.json` through `N.root.json`), the new metadata, the new `<sha256>.recipes.json`, and `404.html`. `sign.ts renew` signs only for a whole release tree with no foreign file. `state.ts check-renew` refuses a tree older than `https://registry.ownmcp.dev/1/`. `deploy` in both `publish.yml` and `refresh.yml` runs `state.ts check-deploy` on `served` before uploading.

### Layout of `ownmcp-integrations/registry`

| Path | Contents |
| --- | --- |
| `main`: `registry.json` | `recipes` entries (`id`, `version`, `source.repository`, `source.commit`, `sameId` items with `digest` and `read`, optional `accountsWait`) and `withdrawn` entries (`id`, `from`, `through`, `reason`). |
| `main`: `recipes/<id>/` | `recipe.json`, `icon.svg`, and optional `cases.json`. |
| `main`: `roots/N.root.json` | Sequential signed root files. |
| `main`: `.github/workflows/` | `check.yml`, `publish.yml`, and `refresh.yml` from `release/registry/workflows/`. |
| `served` | Tree served by GitHub Pages. Starts as 1 empty commit and receives writes from workflows only. |

## Keys

| Key | Kind | Signs | Valid |
| --- | --- | --- | --- |
| Root (3 keys, 2 needed) | ECDSA P-256 (1 in the Mac Secure Enclave, 2 on paper) | `N.root.json` | 2 years |
| Recipes | Ed25519 | `targets.json`, `snapshot.json` | 365 days |
| Freshness | Ed25519 | `timestamp.json` | 14 days |

Key 1 lives in the Secure Enclave of the Mac and is bound to the fingers enrolled in Touch ID when it was made. Keys 2 and 3 are two handwritten papers with 36 characters each, kept in two separate places and typed only in macOS Recovery. The registry and the app updates each have a root of their own. `paper.sh` computes a separate private key from the same paper for each of them, so the two roots share no key.

## Making the first root

This key session creates the real root keys and online keys.

### What goes into the session folder before `start`

- Create a new empty folder, for example `/Users/Shared/ownmcp-root`, with both a folder `registry` and a folder `updates`. Every session makes a new root for both, and `start` and `paper.sh` refuse a session with only one of them.
- For a later root, copy all earlier `1.root.json` through `N.root.json` files into that folder (`registry` from `roots/` in `ownmcp-integrations/registry`, and `updates` from `release/tuf/roots/` in `ownmcp/ownmcp`). Before the first release of the registry, copy `release/registry/root.json` from `ownmcp/ownmcp` as `registry/1.root.json`, since it stands in `roots/` of `ownmcp-integrations/registry` only after step 4 of [The first release](#the-first-release). For `updates`, also copy `<N>.targets.json` of the last root from `release/tuf/roots/`. If only one of the two has an earlier root (which is the case only if the other one has never had a root on `main` of `ownmcp/ownmcp`), the other folder starts without one, and both papers are needed: either both typed (`typed typed`), or one typed and the other new (`typed new` or `new typed`).
- For the first `updates` root, place `snapshot.pem`, `timestamp.pem`, `releases.pem` (public Ed25519 keys), and `minisign.pub` (the public key of the updater) in `updates/`. For a later `updates` root, add a file only for a key that changes.

### First session

Before running `start`, create the `registry-publish` and `registry-refresh` environments from the settings table below, sign in to `gh`, and close T3 Code and every other agent on the Mac. For a moment the private online keys are in the memory of the Mac.

1. Prepare the session folder:

   ```sh
   bun release/registry/ceremony.ts start <session folder> <folder of the Mac keys>
   ```

   `start` compiles `touch-key.swift` with `swiftc` and makes one key per root in the Secure Enclave. The key files in `<folder of the Mac keys>` open only on this Mac. Keep `<folder of the Mac keys>` on this Mac for later sessions. For `registry`, `start` makes the two online keys in memory and hands each private key to `gh secret set` on standard input, so no file holds them. It then copies `paper.sh` and writes `order` into `<session folder>`.
2. Shut down the Mac. Hold the power button until the startup options appear, choose Options, sign in, and open Utilities, Terminal.
3. Unlock the data volume. Run `diskutil apfs list` to find its name, then run `diskutil apfs unlockVolume <name>` and enter the password. Change to the session folder below `/Volumes/Data`, for example:

   ```sh
   cd /Volumes/Data/Users/Shared/ownmcp-root
   ```

4. Hash `paper.sh`:

   ```sh
   sha256 paper.sh
   ```

   Write the 64 characters on a sheet and compare them with the SHA-256 in the pull request that added or last changed `paper.sh`, opened on another device. A later session compares them with the sheet. After a new version of `paper.sh`, the hash differs from the sheet: compare it with the pull request that changed `paper.sh`, opened on another device, and write the new hash on the sheet in place of the old one. A hash that differs without such a pull request means stop. Reading the script first with `less paper.sh` is optional. Whoever skips it trusts the review and GitHub.
5. Run `paper.sh` to create both papers and sign:

   ```sh
   bash paper.sh . new new
   ```

   Write down each paper by hand and type it back when prompted. The script shows each root's number, its date, and each key as `NEW` or `stays`. Type `yes` when all of it is right. Write the code of each root on the sheet. The sheet is no secret.

   If `paper.sh` stops:
   - Before both papers were typed back: run the same command again in the same folder and throw away the papers written so far.
   - After both papers were typed back in the first session, or if its roots are thrown away: strike out their two codes on the sheet if codes were written. The papers stay good. Go on with `bash paper.sh . typed typed`, because `new new` would make a second pair of papers.
   - In a later session that made a new paper, or if its roots are thrown away: tear up the paper that this session made new, prepare a fresh folder with `start`, and use the same arguments as before, which makes another new paper.
   - If it says `This folder was used before`, the folder holds signed files already. Prepare a fresh folder with `start`.
6. Put each paper into an envelope before macOS starts again. A paper is never typed, photographed, or shown to a camera in macOS. Restart the Mac.
7. Finish the session in macOS:

   ```sh
   bun release/registry/ceremony.ts end <session folder> <folder of the Mac keys>
   ```

   `end` compares both roots before the first touch. It asks for one touch per root and one for the target list of `updates`, and it writes `<session folder>/registry/1.root.json`, `<session folder>/updates/1.root.json`, and `<session folder>/updates/1.targets.json` only after both roots pass every check. After a refused or missed touch, run the same command again.
8. Check each new root with the desktop trust reader before committing anything or moving the second paper. Build the reader as in [State today](#state-today), then run from the repository root with an empty folder and no published file:

   ```sh
   mkdir -p <empty folder>/metadata
   cp <session folder>/registry/*.root.json <empty folder>/metadata/
   ls <empty folder>/metadata
   apps/desktop/target/debug/examples/check <new store folder> <session folder>/registry/1.root.json file://<empty folder>/ recipes.json 1
   ```

   `ls <empty folder>/metadata` must list every root up to the new one. If the new root is missing there, the reader never sees it and still ends like a good chain. Run the same commands for `<session folder>/updates/*.root.json` and `<session folder>/updates/1.root.json` with another empty folder and another new store folder. Both `<empty folder>` and `<new store folder>` must be absolute paths, and `<empty folder>` must be a path without spaces: in a path with a space the reader misses every root after root 1 and still ends like a good chain. The reader starts at root 1 and follows each later root. The command always ends with an error, and the error tells the result:
   - Good root: `Tough(Transport {` with `kind: FileNotFound` and an address that ends with `/metadata/timestamp.json`. The reader accepted the root chain and stopped at the first file that only a release writes.
   - Bad root: `Tough(VerifyTrustedMetadata {` (too few signatures on root 1), `Tough(VerifyMetadata { role: Root` (bad later root), or `Tough(ExpiredMetadata { role: Root` (expired). Strike out the two codes of these roots on the sheet. In the first session, make both roots again in a fresh folder from `start` with `bash paper.sh . typed typed` before the papers go to their places. In a later session, throw both roots away, tear up any paper that this session made new, prepare a fresh folder with `start`, and use the same arguments as before, which makes another new paper.

   The reader reads the thresholds of the other roles only at a release. `end` refuses wrong thresholds before it asks for a touch.
9. Commit `<session folder>/registry/1.root.json` as `release/registry/root.json` on `main` of `ownmcp/ownmcp`. Commit `<session folder>/updates/1.root.json` to two places on `main` of `ownmcp/ownmcp`: `release/tuf/root.json` (the root that the app carries) and `release/tuf/roots/1.root.json`. Commit `<session folder>/updates/1.targets.json` as `release/tuf/roots/1.targets.json`. The next session copies its earlier `updates` files from `release/tuf/roots/` and its earlier `registry` files from `roots/` in `ownmcp-integrations/registry` (or, before step 4 of [The first release](#the-first-release), copies `release/registry/root.json` from `ownmcp/ownmcp` as `registry/1.root.json`). Bring the second paper to its separate place.

## Settings of the registry repository

Apply these settings in `ownmcp-integrations/registry` before the first release. Create both environments before running `ceremony.ts start`, which sets their secrets.

| Setting | Configuration |
| --- | --- |
| Branch rule for `main` | Pull request required, check `check` required, branch up to date before merge, squash merge only, no bypass. |
| Branch rule for `served` | No force push, no deletion. |
| Environment `registry-publish` | Branch `main` only, 1 required reviewer, no admin bypass, "Prevent self-review" off. Secrets: `REGISTRY_RECIPES_KEY`, `REGISTRY_FRESHNESS_KEY` (set by `ceremony.ts start`). |
| Environment `registry-refresh` | Branch `main` only, no reviewer. Secret: `REGISTRY_FRESHNESS_KEY` (set by `ceremony.ts start`). |
| GitHub Pages | Source: GitHub Actions. Custom domain: `registry.ownmcp.dev`. HTTPS enforced. |

Restricting `registry-publish` and `registry-refresh` to `main` prevents workflows on other branches from reaching the keys. "Prevent self-review" stays off in `registry-publish` because 1 account merges and approves releases.

## The first release

Every step below needs the real root on `main` of `ownmcp/ownmcp` and the environment secrets set.

1. Create branch `served` with 1 empty commit.
2. Confirm `https://registry.ownmcp.dev/1/metadata/timestamp.json` answers with a valid certificate, no redirect, and HTTP `404`. Every pull request check and build fails without that answer.
3. Put at least 2 commits on `main`. Each build compares `HEAD` against `HEAD^1`.
4. Copy `check.yml` and `publish.yml` from `release/registry/workflows/` into `.github/workflows/` and set `OWNMCP_SHA` to a commit on `main` of `ownmcp/ownmcp` that holds the real `release/registry/root.json`. Commit the identical file at `roots/1.root.json`.
5. Run `publish.yml` on `main` and approve `sign` in `registry-publish`.
6. Add `refresh.yml` (with the same `OWNMCP_SHA`) to `main` after the first release. Nothing exists to renew before that.

## Normal release and what to read before an approval

Running releases in `ownmcp-integrations/registry` needs the real root.

### Release flow

1. Open a pull request against `main`. `check.yml` compares against `HEAD^1` (`AGAINST=reviewed`), runs `recipe validate`, `recipe test`, and `recipe diff`, and writes the summary.
2. Merge by squash merge. `publish.yml` runs `build` on `main` against the newest signed state across the host and `served` (`AGAINST=served`).
3. Approve `sign` in `registry-publish` when `recipes.json`, `roots/`, or tree wholeness changed (`news=true`), or after any manual start of `publish.yml` (`workflow_dispatch`) even without news.
4. `sign` installs zero packages, stops with a red run when `main` has a newer commit than the run, and re-checks that the newest signed state did not move. When `main` has a newer commit, approve the newest run of `publish.yml` or start it by hand, because it holds the earlier changes too. A run that waited for approval while the tools were repaired can no longer sign with the old tools. Otherwise `sign` rebuilds `recipes.json` with `bytes.ts`, checks its SHA-256 against `build`, signs, and pushes to `served`. `build again` starts a new `publish.yml` run on `main` if another release landed first.
5. `deploy` uploads `served` to GitHub Pages. `verify` runs `apps/desktop/crates/trust/examples/check.rs` against `https://registry.ownmcp.dev/1/` up to 30 times, 30 seconds apart, until the SHA-256 matches.

### Release rules

- Name, origin, sign-in request, and version-step rules apply against `HEAD^1` and against the newest signed state (the host or `served`, including a signed release not yet deployed). Withdrawing the served version lifts those checks for the served version only.
- `accountsWait` needs a new plain-text reason each time the sign-in request changes again (`AccountsWaitRepeated` otherwise).
- `roots/1.root.json` must equal `release/registry/root.json` at `OWNMCP_SHA` byte for byte.
- `check.yml` and the `build` job of `publish.yml` refuse an `OWNMCP_SHA` that does not follow the one before this change (`HEAD^1`) on `main` of `ownmcp/ownmcp`. To undo a bad version of the tools, repair it on `main` of `ownmcp/ownmcp` and set `OWNMCP_SHA` to the newer commit.
- Every root file must equal the exact output of `ceremony.ts end`.
- A reviewed root cannot change or leave `roots/` (`RootChanged`).
- Any valid root on the host or on `served` that is absent from `roots/` stops `check.yml`, `publish.yml`, and `refresh.yml`. Start a new run of `publish.yml` with "Run workflow" on `main` if the run is older than that root. Restore the root file in `roots/` otherwise.
- Withdrawing a recipe's own version without a higher version switches its integration off until a next version. Keep its entry in `registry.json` (`RecipeMissing` otherwise). Keep `recipes/<id>/recipe.json` and `recipes/<id>/icon.svg` in `main` (`FilesMissing` otherwise).

### What to read before an approval

1. Read every change in `.github/` since the last release. A changed `publish.yml` controls the summary, and no script inside it can protect it.
2. Check the summary for `No reviewed root vouches for the state on the host. The release was not compared with it.` Find the cause before approving.
3. Check each withdrawal reason (quoted in backticks), each `sameId` declared `read` (quoted in backticks), each `accountsWait` plain-text reason, each recipe's `Changed values` diff, and the `Roots` list (file name, SHA-256, expiry).

## Stolen or lost key: issuing a new root

Every rotation needs the real root keys.

### Incident actions

| Incident | Action |
| --- | --- |
| Lost or stolen `recipes` key | Issue root `N+1` with `ceremony.ts start ... new-online` and `paper.sh . typed absent` (or `absent typed`), which replaces both online keys and their GitHub secrets. If no foreign release was published, [publish both new roots](#publishing-the-roots-of-a-session) and approve or run `publish.yml` on `main`. If the thief published a release, follow [Foreign release on the host](#foreign-release-on-the-host) instead of the plain publishing step. |
| Lost or stolen `freshness` key | Issue root `N+1` with `ceremony.ts start ... new-online` and `paper.sh . typed absent` (or `absent typed`), which replaces both online keys and their GitHub secrets. [Publish both new roots](#publishing-the-roots-of-a-session) and approve or run `publish.yml` on `main`. |
| Stolen online key signed a far-future version | `check.yml`, `publish.yml`, and `refresh.yml` stop while the served version is not lower than the current second and tell you to check the runner clock, wait, or replace the key with a new root. Issue root `N+1` with `ceremony.ts start ... new-online` and `paper.sh . typed absent` (or `absent typed`), [publish both new roots](#publishing-the-roots-of-a-session), and approve or run `publish.yml`. Devices drop stored version numbers for the replaced role under the new root, and the next release passes. |
| 1 root key lost or stolen | Mac lost or stolen, or Touch ID changed: issue root `N+1` with `ceremony.ts start ... new-mac` and `paper.sh . typed typed`. Paper 2 lost or seen: issue root `N+1` with `ceremony.ts start` (no option) and `paper.sh . new typed`. Paper 3 lost or seen: issue root `N+1` with `ceremony.ts start` (no option) and `paper.sh . typed new`. [Publish both new roots](#publishing-the-roots-of-a-session). |
| 2 root keys lost or stolen | Lost: no root `N+1` is possible, installed recipes keep running, and the app needs a new version with another first root and another address. Stolen: take the same steps and remove `/1/` from the host at once. |

### Rotating to root `N+1`

Issuing a later root `N+1` (for example every two years or after a loss) follows the same steps as the first session, with the `start` option and `paper.sh` arguments from this table:

| Reason | `start` option | `paper.sh` arguments |
| --- | --- | --- |
| New date only | none | `typed absent` or `absent typed` |
| New online keys of the registry | `new-online` | `typed absent` or `absent typed` |
| Mac lost, or a finger added or removed in Touch ID | `new-mac` | `typed typed` |
| Paper 2 lost or seen by somebody | none | `new typed` |
| Paper 3 lost or seen by somebody | none | `typed new` |

Pass any `start` option after the folders, and pass the two paper arguments to `paper.sh` (the first argument is paper 2, and the second is paper 3):

```sh
bun release/registry/ceremony.ts start <session folder> <folder of the Mac keys> [new-mac] [new-online]
bash paper.sh . <paper 2> <paper 3>
```

Differences from the first session:

- Prepare the session folder with the earlier files listed under [What goes into the session folder before `start`](#what-goes-into-the-session-folder-before-start).
- `start` refuses to run when the key of the Mac named in the last root is missing from `<folder of the Mac keys>`, and tells you to pass `new-mac`.
- `new-online` replaces the secrets on GitHub at `start`. Nothing can be published until the new root is in `roots/`. Start `refresh.yml` by hand before `start`, since `start` replaces the secrets; the state on the host then stays good for 14 days.
- In macOS Recovery, `paper.sh` asks for the code of root `N` from the sheet. A root that the sheet does not name is refused.
- If the sheet is lost, press Enter at the code prompt. The script then trusts nothing from root `N` and shows every key as `NEW`. It needs both papers, or one existing paper and a new one. Never copy a code from a computer onto the sheet, since anybody can compute one.
- A `NEW` key on a day without such a change means stop and throw the session folder away.
- After making a new paper, keep the old paper until both new roots are public, and keep the two papers in two separate places.
- Follow [Publishing the roots of a session](#publishing-the-roots-of-a-session) to publish both roots or throw them away.

### Publishing the roots of a session

Every session after the first makes root `N+1` for `registry` and for `updates`. `N` is counted separately for each of the two, so they can have different numbers, for example registry root 3 and updates root 2. Both go public together, or both are thrown away. If one of them is public already, publish the other one too.

- Commit `<session folder>/registry/<N+1>.root.json` as `roots/<N+1>.root.json` in `ownmcp-integrations/registry` by pull request.
- Commit `<session folder>/updates/<N+1>.root.json` and `<session folder>/updates/<N+1>.targets.json` into `release/tuf/roots/` in `ownmcp/ownmcp` by pull request.
- Strike the old codes out on the sheet once both new roots are public. If both roots are thrown away, strike out their two codes and tear up any paper that this session made new.

## Repairs

These repairs run in `ownmcp-integrations/registry` and need the real root.

### Red renewal or release

Start a new run of `refresh.yml` or `publish.yml` with "Run workflow" on `main`, and leave "Re-run jobs" alone. "Re-run jobs" repeats the old commit with the old workflow file and old `OWNMCP_SHA`, while "Run workflow" on `main` uses the newest commit and any repair that just landed.

### Foreign release on the host

1. Issue root `N+1` with `ceremony.ts start ... new-online` (replaces both online keys and updates their environment secrets).
2. Read the foreign version and its number: the red check names it, and the `Only on the host` section of the build summary lists unknown recipes and withdrawals that exist only on the host.
3. Open one pull request in `ownmcp-integrations/registry` with `roots/<N+1>.root.json`, the withdrawal of the exact foreign version in `registry.json`, and a higher version of the real recipe if the foreign release used the same number. A pull request with the new root alone turns red, since `check.yml` compares it with the foreign release on the host.
4. Merge the pull request and approve `publish.yml`.
5. Publish the root of `updates` as in [Publishing the roots of a session](#publishing-the-roots-of-a-session).

### More than 14 days without a renewal

1. `sign.ts renew` refuses an expired `timestamp.json`.
2. Start `publish.yml` by hand on `main` (`workflow_dispatch`). Approve `sign` in `registry-publish` to sign a new `timestamp.json`.

### Public address serves no signed state

1. `refresh.yml` stops in `state.ts check-renew` with `The public address serves no state that a reviewed root signed. A release repairs it.`
2. Start `publish.yml` by hand on `main` (`workflow_dispatch`) and approve `sign` in `registry-publish`.

## What turns red

All three workflows need the real root. `registry-workflows.yml` also needs the workflows in `ownmcp-integrations/registry`.

| Workflow | Starts | Red when |
| --- | --- | --- |
| `refresh.yml` in `ownmcp-integrations/registry` | Daily at 03:43 UTC, or by hand | The renewal or deployment fails, `targets.json` or `snapshot.json` has fewer than 60 days left, or the newest root has fewer than 120 days left. `expiry` runs even after a failed renewal or deployment and writes remaining device acceptance days to the summary. |
| `registry-state.yml` in `ownmcp/ownmcp`, job `registry verify` | By hand | The desktop reader rejects `https://registry.ownmcp.dev/1/`, or `timestamp.json` is older than 3 days. Only a run on `main` against `https://registry.ownmcp.dev/1/` opens or closes the issue `The public recipe registry`. Job `registry report` opens it and assigns it to `stickerdaniel`. The next green run on `main` against that address closes it. |
| `registry-workflows.yml` in `ownmcp/ownmcp` | By hand | The workflows on `main` of `ownmcp-integrations/registry` differ from `release/registry/workflows/` at the `OWNMCP_SHA` in `publish.yml`. It opens or updates the issue `Workflows of the recipe registry`, assigns it to `stickerdaniel`, and closes it when they match again. |

Once the daily schedule of `registry-state.yml` starts at launch, a failed `refresh.yml` shows up in `registry verify` when `timestamp.json` is between 3 and 4 days old, which leaves at least 10 of the 14 days for a repair.
