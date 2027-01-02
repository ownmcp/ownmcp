# Recipe Registry

## State today

`release/registry/root.json` and `release/tuf/root.json` are the first real roots. Both end on 2027-12-01. The secrets of the four environments are set. The registry is public at `https://registry.ownmcp.dev/1/`.

Works today:

- Tests in `release/registry/` and the local drill with `scripts/release/registry-drill.ts`, both with test keys
- `keys.ts` (`check`, `renew`) and `root.ts check`
- Building the desktop app for users, with the real roots inside
- `registry verify` in `.github/workflows/registry-state.yml` against `https://registry.ownmcp.dev/1/`
- `.github/workflows/registry-workflows.yml`
- Installing a recipe from `https://registry.ownmcp.dev/1/`

Build the desktop trust reader in `apps/desktop` before running the local drill:

```sh
cargo build --locked -p ownmcp-trust --example check
```

Run the drill from the repository root:

```sh
bun --no-install scripts/release/registry-drill.ts apps/desktop/target/debug/examples/check
```

`registry verify` and `.github/workflows/registry-workflows.yml` start every day, and by hand (`workflow_dispatch`).

## What this folder contains

| Path | Role |
| --- | --- |
| `bytes.ts` | Builds `recipes.json` bytes with zero packages. |
| `candidate.ts` | Validates `registry.json` and `recipes/<id>/`, builds `recipes.json`, writes `summary.md`, and refuses broken rules by name. |
| `take.ts` | Copies a released recipe from a commit of its repository into a checkout of the registry, and compares the registry with those commits (`check`). |
| `check-folder.ts` | Checks the repository of a recipe on the computer of its author with the rules of a release, and names the version that the registry takes it as. |
| `licences.ts` | Compares `recipes/LICENSE` with the reviewed text, and finds the licence of each logo in `NOTICE.md`. |
| `sign.ts` | Signs a release (`release`), signs a new `timestamp.json` (`renew`), and checks days until expiry (`expiry`). |
| `site.ts` | Defines the served layout (`1/metadata/`, `1/targets/`, `404.html`), verifies signatures and tree wholeness, enforces rising versions, and checks `timestamp.json` age (`age`). |
| `state.ts` | Reads the newest signed state across `https://registry.ownmcp.dev/1/` and branch `served` against reviewed roots (`newest`, `news`, `check-renew`, `check-deploy`, `left`). |
| `keys.ts` | Makes the root and online keys for the registry and app updates (`make`), compares both copies of each root key (`check`), and signs the next root (`renew`). |
| `root.ts` | Checks a root chain (`check`), refuses a root that names more than one key for a role, and detects unreviewed roots. |
| `root.json` | The first root, which the app carries. |
| `roots/` | `N.root.json`, every root of the registry. |
| `workflows/` | Workflow templates `check.yml`, `publish.yml`, and `refresh.yml` for `ownmcp-integrations/registry`. |
| `*.test.ts`, `*.fixture.ts` | Tests, test-key fixtures, and stand-ins for `vault-run`, `security`, and `gh`. |

Online metadata (`targets.json`, `snapshot.json`, `timestamp.json`) takes Unix seconds at signing time as its version. Root metadata (`N.root.json`) takes sequential integers starting at `1`. `recipes.json` has a 32,000,000-byte limit, enough for 200 recipes of 59 KB with a README of 64 KB each. An app loads the file within 30 seconds or tries again later. 26 MB need a connection of 7 Mbit/s for that, 32 MB one of 9 Mbit/s. Each entry holds the publisher, the repository with its number at GitHub and the commit of its recipe, the text of its `README.md` (64,000 bytes at most), and the length and SHA-256 of every file in `recipes/<id>/`. The signature covers `cases.json` through its SHA-256. `releaseOf` in `packages/format/release.ts` makes the page of a release from an entry and its `cases.json`, and refuses a file with other bytes.

The README is the text of an author outside of OwnMCP. Show it without HTML and without loading images, and give it to an assistant only as text that is marked as the words of the author.

`OWNMCP_SHA` in `check.yml`, `publish.yml`, and `refresh.yml` pins the `ownmcp/ownmcp` commit that supplies the scripts. Every workflow in `ownmcp-integrations/registry` must name the same `OWNMCP_SHA`. Every run refuses another pin or a commit outside `main` of `ownmcp/ownmcp`.

A release rebuilds `served` from the metadata and target files verified by the newest reviewed root. It drops every other file. It writes all reviewed roots (`1.root.json` through `N.root.json`), the new metadata, the new `<sha256>.recipes.json`, and `404.html`. `sign.ts renew` signs only for a whole release tree with no foreign file. `state.ts check-renew` refuses a tree older than `https://registry.ownmcp.dev/1/`. `deploy` in both `publish.yml` and `refresh.yml` runs `state.ts check-deploy` on `served` before uploading.

### Layout of `ownmcp-integrations/registry`

| Path | Contents |
| --- | --- |
| `main`: `registry.json` | `publishers` entries (`id`, `name`), `recipes` entries (`id`, `version`, `publisher`, `source.repository`, `source.repositoryId`, `source.commit`, `sameId` items with `digest` and `read`, optional `accountsWait`, optional `movedFrom` items with `repositoryId` and `reason`), `withdrawn` entries (`id`, `from`, `through`, `reason`), and optional `retired` entries (`id`, `reason`, optional `successor`). |
| `main`: `recipes/<id>/` | `recipe.json`, `icon.svg`, and optional `cases.json` and `README.md`. |
| `main`: `recipes/LICENSE` | The reviewed text of `Elastic-2.0`, the licence of every recipe. |
| `main`: `NOTICE.md` | One table row for each logo: `` `recipes/<id>/icon.svg` `` in the first column, its licence in the last. |
| `main`: `roots/N.root.json` | Copies of `release/registry/roots/` in `ownmcp/ownmcp`. |
| `main`: `.github/workflows/` | `check.yml`, `publish.yml`, and `refresh.yml` from `release/registry/workflows/`. |
| `served` | Tree served by GitHub Pages. Starts as 1 empty commit and receives writes from workflows only. |

## Keys

Every key is an Ed25519 key, and one signature is enough. A root of Ed25519 keys ends on 2027-12-01 at the latest, also after `renew`. From that day on, `make` and `renew` refuse to write a root.

| Line | Key | Signs | Valid | Place |
| --- | --- | --- | --- | --- |
| Registry | Root | `N.root.json` | 2 years, until 2027-12-01 at the latest | Vault and login keychain |
| Registry | Recipes | `targets.json`, `snapshot.json` | 365 days | `REGISTRY_RECIPES_KEY` in `registry-publish` |
| Registry | Freshness | `timestamp.json` | 14 days | `REGISTRY_FRESHNESS_KEY` in `registry-publish` and `registry-refresh` |
| App updates | Root | `N.root.json` and the list `N.targets.json` | 2 years, until 2027-12-01 at the latest | Vault and login keychain |
| App updates | Releases | `releases.json` | Set by the release workflow | `UPDATES_RELEASES_KEY` in `app-release` |
| App updates | Snapshot | `snapshot.json` | Set by the release workflow | `UPDATES_SNAPSHOT_KEY` in `app-release` |
| App updates | Timestamp | `timestamp.json` | Set by the release workflow | `UPDATES_TIMESTAMP_KEY` in `app-release` and `app-refresh` |
| App updates | Updater (Minisign) | The update packages | No date | `UPDATES_MINISIGN_KEY` in `app-release` |

The registry and the app updates have separate root keys, because a root file names no product. Each root key is stored in the vault folder `MacBook only` and in the login keychain of the MacBook. Both entries are named `OwnMCP root key (<registry or updates>, <first 8 characters of the key id>)`.

Whoever can read a vault entry can sign a root and an update for every user.

Public files on `main` of `ownmcp/ownmcp`:

| File | Contents |
| --- | --- |
| `release/registry/root.json`, `release/tuf/root.json` | The first root of the registry and of the app updates, which the app carries |
| `release/registry/roots/`, `release/tuf/roots/` | Every root as `N.root.json` |
| `release/tuf/roots/N.targets.json` | The list that names the releases key and the updater key. It has the number and the date of root `N`. |
| `release/tuf/minisign.pub` | The public updater key |

### Making the keys

`make` runs on the MacBook before the first release. It needs `vault-run`, a signed-in `gh`, and the repository packages.

Run `make` and `renew` only from a fresh checkout of `main`. An outdated checkout still holds the placeholders, so running `make` there replaces online keys that are already in use. The same happens while the pull request with the first roots is open, so never run `make` again after it has ended without an error.

1. Create the four environments: `registry-publish` and `registry-refresh` in `ownmcp-integrations/registry`, and `app-release` and `app-refresh` in `ownmcp/ownmcp`. Each allows branch `main` alone and has no required reviewer. `make` stops before creating any key when an environment differs.
2. Run from the repository root:

   ```sh
   bun install --frozen-lockfile
   bun release/registry/keys.ts make
   bun release/registry/keys.ts check
   ```

3. Commit `root.json` and `roots/` in `release/registry/`, and `root.json`, `roots/`, and `minisign.pub` in `release/tuf/`, by pull request.

`make` stores each root key in both places and reads both copies back before writing a root. It passes the six online keys to `gh secret set` on standard input. It creates keys only for lines whose `root.json` is still the placeholder.

In a first run, the output line for each root key ends with `(new)` for both places. A line without `(new)` means `make` reused an existing key. Stop and find out where that key came from before committing a root.

After a stop, run `make` again. It reuses any root keys already stored and replaces the online keys. Four error messages need a fix first (in `check` and `renew` as well):

| Message | Step |
| --- | --- |
| `The copy in the vault does not read back as <name>.` or `The vault entry <name>, <reference>, holds no key.` | Write the copy of the keychain into that entry with the command below. |
| `The copy in the keychain does not read back as <name>.` or `The keychain entry <name> holds no key.` | Delete that keychain entry alone: `security delete-generic-password -s "<name>"`. The next run writes the copy again from the vault. |
| `The keychain entry ownmcp-root-<line> holds no key.` | Delete that keychain entry alone: `security delete-generic-password -a ownmcp-root-<line>`. The next run restores the copy from the vault. |
| `More than one key waits for the next root` | Keep the entries of one of the named keys. Rename the vault entries and delete the keychain entries of the others. |

```sh
security find-generic-password -s "<name>" -w | vault-run edit <reference> --password-stdin
```

When the keychain has no matching entry, the command fails with `empty password on stdin`. In that case, rename the vault entry: `vault-run edit <reference> --name <other name>`.

### Checking the keys

```sh
bun release/registry/keys.ts check
```

`check` syncs the vault, compares both copies of each root key with the newest root, and restores any missing copy. It prints only entry names and references. Run it after `make`, before and after `renew`, and after changing the vault server or MacBook.

### Replacing keys

```sh
bun release/registry/keys.ts renew <registry|updates> [--root] [--online]
```

`renew` writes root `N+1` with a new expiry date. The old root key signs it, and the new root key also signs it when `--root` is passed.

| Option | Changes |
| --- | --- |
| None | The date alone |
| `--root` | A new root key with entries of its own. The old key stays in both places. |
| `--online` | New online keys of this line, and their secrets on GitHub |

For `updates`, `renew` also writes the target list `N+1.targets.json`.

1. Run `check`, then `renew`, then `check` again. After a stop, run the same `renew` again.
2. Commit the new files by pull request in `ownmcp/ownmcp`.
3. For `registry`, copy `release/registry/roots/<N+1>.root.json` to `roots/<N+1>.root.json` in `ownmcp-integrations/registry` by pull request, then [start a release](#starting-a-release). For `updates`, start [`publish.yml`](../../.github/workflows/publish.yml) of this repository with `offer` and the current version, which serves `release/tuf/roots/`.

`renew registry --online` replaces the secrets on GitHub immediately, so `refresh.yml` stays red until the release in step 3. Run `refresh.yml` before `renew` so the served state stays valid for 14 days.

### After a loss or a leak

| Case | Step | Result on a device |
| --- | --- | --- |
| One copy of a root key is lost | Run `check`. | The root stays the same. |
| A root key leaked | Run `renew <line> --root --online` and publish the new root. | Installed and new apps take root `N+1` and refuse a root that the old key alone signed. |
| An online key leaked or is wrong | Start no release. Leave the secret in place, so that the daily renewal goes on. Run `renew <line> --online` and publish the new root. | Apps take root `N+1` and refuse files signed with the old key. |
| A stolen online key signed a release or a far-future version | Follow [Foreign release on the host](#foreign-release-on-the-host). | Apps drop the version numbers of the replaced key and take the next release. |
| A root is close to its date | Run `renew <line>` and publish the new root. A root of Ed25519 keys that ends on 2027-12-01 needs another kind of key first, because `renew` gives it no later date. | Apps take root `N+1`, also after the date of root `N`. |
| Both copies of a root key are lost | Follow [Both copies are lost](#both-copies-are-lost). | Installed apps go on, and take the new app version, until the date of the root. |

A thief with a root key who also controls the download address can publish a root `N+1` first. Installed apps then follow the thief until a person installs a version with a new trust folder from GitHub.

### Both copies are lost

The old online keys keep working until the root expires, as long as their secrets stay on GitHub. Because GitHub never returns stored secrets, the new line needs environments of its own. Ship an app version with the new first root before the old root expires:

1. Create two new environments for the lost line, as in step 1 of [Making the keys](#making-the-keys). For `registry`, create them in a new repository serving the new address, because `check.yml` refuses a new first root in the old repository. Update `lines` in `keys.ts` with the new environment names and repository. Leave the old environments, their secrets, and the daily renewal untouched.
2. Rename every remaining vault entry `OwnMCP root key (<line>, …)` and delete every keychain entry of that name, so `make` ignores earlier keys.
3. Delete the `roots/` folder of this line and restore the placeholder (a file starting with `{"placeholder"`) in its `root.json`.
4. Run `make`. It recreates only this line and leaves the other line untouched.
5. Give the app a new address and a new folder for this line's trust state. An app prefers its stored root to the bundled one, so it would refuse the new root in the old folder.
6. Ship this app version to installed apps through app updates. When the app updates are the lost line, sign the release with the keys in the old environments and serve it at the old address.
7. After the old root expires, installed apps without this version accept no updates. Users must then install the new version from GitHub and verify its SHA-256.

## Settings of the registry repository

Apply these settings in `ownmcp-integrations/registry` before the first release. `keys.ts make` sets the secrets.

| Setting | Configuration |
| --- | --- |
| Branch rule for `main` | Pull request required, check `check` required, branch up to date before merge, squash merge only, no bypass. |
| Branch rule for `served` | No force push, no deletion. |
| Environment `registry-publish` | Branch `main` only, no reviewer. Secrets: `REGISTRY_RECIPES_KEY`, `REGISTRY_FRESHNESS_KEY`. |
| Environment `registry-refresh` | Branch `main` only, no reviewer. Secret: `REGISTRY_FRESHNESS_KEY`. |
| GitHub Pages | Source: GitHub Actions. Custom domain: `registry.ownmcp.dev`. HTTPS enforced. |

Restricting `registry-publish` and `registry-refresh` to `main` prevents workflows on other branches from reaching the keys. A release requires a manual start that names its commit, and no workflow can start another workflow.

## The first release

Every step below needs the real root on `main` of `ownmcp/ownmcp` and the environment secrets set.

1. Create branch `served` with 1 empty commit.
2. Confirm `https://registry.ownmcp.dev/1/metadata/timestamp.json` answers with a valid certificate, no redirect, and HTTP `404`. Every pull request check and build fails without that answer.
3. Put at least 2 commits on `main`. Each build compares `HEAD` against `HEAD^1`.
4. Copy `check.yml` and `publish.yml` from `release/registry/workflows/` into `.github/workflows/` and set `OWNMCP_SHA` to a commit on `main` of `ownmcp/ownmcp` that holds the real `release/registry/root.json`. Commit every file of `release/registry/roots/` to `roots/`.
5. [Start a release](#starting-a-release).
6. Add `refresh.yml` (with the same `OWNMCP_SHA`) to `main` after the first release. Nothing exists to renew before that.

## Normal release and what to read before it

Running releases in `ownmcp-integrations/registry` needs the real root.

### Release flow

1. Copy the recipe from its repository into a branch of `ownmcp-integrations/registry`, and add the row of a new logo to `NOTICE.md`. The commit must be on `main` of its repository, with no failed check. An id stays with the repository that first released it. `gh` needs access to that repository.

   ```sh
   bun release/registry/take.ts <registry checkout> <owner/repository> <full commit> <version> [<reason of a move>]
   bun release/registry/take.ts check <registry checkout>
   ```

2. Open a pull request against `main`. `check.yml` compares against `HEAD^1` (`AGAINST=reviewed`), runs `recipe validate`, `recipe test`, and `recipe diff`, and writes the summary.
3. Run `take.ts check` again on the newest commit of the pull request. `check.yml` has no access to the repositories of the recipes, so it skips this comparison. Merge by squash merge once the command succeeds. The push starts `publish.yml`, which runs `build` against the newest signed state across the host and `served` (`AGAINST=served`) without signing. The summary ends with `news=true` when a release would change the served tree.
4. [Start a release](#starting-a-release). Only a run that names its commit runs the job `sign`.
5. `sign` installs zero packages. It fails when the input `commit` differs from the run's commit, when `main` has a newer commit, or when another release was served since the build. In each case, start again from the newest summary. Otherwise `sign` rebuilds `recipes.json` with `bytes.ts`, checks its SHA-256 against `build`, signs, and pushes to `served`.
6. `deploy` uploads `served` to GitHub Pages. `verify` runs `apps/desktop/crates/trust/examples/check.rs` against `https://registry.ownmcp.dev/1/` up to 30 times, 30 seconds apart, until the SHA-256 matches.

### Starting a release

1. Open the newest run of `publish.yml` on `main`. When that run is older than the last change on the host, start one without an input: it builds and writes the summary without signing.
2. Read the summary as in [What to read before a release](#what-to-read-before-a-release). Its first line names the commit.
3. Start `publish.yml` with that commit:

   ```sh
   gh workflow run publish.yml --repo ownmcp-integrations/registry --ref main -f commit=<commit>
   ```

### Release rules

- Name, origin, sign-in request, and version-step rules apply against `HEAD^1` and against the newest signed state (the host or `served`, including a signed release not yet deployed). Withdrawing the served version lifts those checks for the served version only.
- A new origin for the sign-in of a recipe is refused (`OriginAdded`), and an app with an account keeps the old version. Such a recipe needs a decision of its own.
- An id keeps its publisher for good (`PublisherChanged`), and a publisher keeps its name and its row (`PublisherGone`). To hand a recipe to another publisher, retire the id and name the new publisher's id as its `successor`. Each person signs in again there. A successor is a current id with a version that is not withdrawn (`SuccessorUnknown` otherwise). When a successor ends, name the next one in the older row too, or remove it there. A row cannot lose a successor that goes on (`SuccessorGone`).
- A repository counts by its number at GitHub (`source.repositoryId`), and another name of it passes. After a repository got another name, `take.ts check` stays red for its recipe until you take a new version under the new name. To move a recipe to another repository, give `take.ts` the reason as its last argument. It adds the number that the recipe leaves to `movedFrom` (`SourceMoved` otherwise). Keep every item of `movedFrom` in later versions (`MoveGone` otherwise).
- `accountsWait` needs a new plain-text reason each time the sign-in request changes again (`AccountsWaitRepeated` otherwise).
- `roots/1.root.json` must equal `release/registry/root.json` at `OWNMCP_SHA` byte for byte.
- `check.yml` and the `build` job of `publish.yml` refuse an `OWNMCP_SHA` that does not follow the one before this change (`HEAD^1`) on `main` of `ownmcp/ownmcp`. To undo a bad version of the tools, repair it on `main` of `ownmcp/ownmcp` and set `OWNMCP_SHA` to the newer commit.
- Every root file must equal the exact output of `keys.ts`.
- A reviewed root cannot change or leave `roots/` (`RootChanged`).
- Any valid root on the host or on `served` that is absent from `roots/` stops `check.yml`, `publish.yml`, and `refresh.yml`. Start a new run of `publish.yml` with "Run workflow" on `main` if the run is older than that root. Restore the root file in `roots/` otherwise.
- Withdrawing a recipe's own version without a higher version switches its integration off until a next version. Keep its entry in `registry.json` (`RecipeMissing` otherwise). Keep `recipes/<id>/recipe.json` and `recipes/<id>/icon.svg` in `main` (`FilesMissing` otherwise).
- An id leaves `registry.json` only through `retired`, and its one row in `retired` stays for good (`RetirementMissing` and `RetirementRepeated` otherwise). A withdrawal of every version switches the integration off and keeps its entry, its publisher and its repository.

### What to read before a release

1. Read every change in `.github/` since the last release. A changed `publish.yml` controls the summary, and no script inside it can protect it.
2. Check the summary for `No reviewed root vouches for the state on the host. The release was not compared with it.` Find the cause before you start a release.
3. Check each withdrawal reason (quoted in backticks), each `sameId` declared `read` (quoted in backticks), each `accountsWait` plain-text reason, each recipe's `Changed values` diff, and the `Roots` list (file name, SHA-256, expiry).
4. Check `Publishers without a served recipe`, `Moves to another repository` and `Successors`. In `publish.yml` these three sections compare with the served release, whatever number of merges lies between. Each move has its reason and both repositories. A repository between two moves can appear as its number alone.

## Repairs

These repairs run in `ownmcp-integrations/registry` and need the real root.

### Red renewal or release

A new run of `publish.yml` signs only when started with the input `commit`, as in [Starting a release](#starting-a-release).

Start a new run of `refresh.yml` or `publish.yml` with "Run workflow" on `main`, and leave "Re-run jobs" alone. "Re-run jobs" repeats the old commit with the old workflow file and old `OWNMCP_SHA`, while "Run workflow" on `main` uses the newest commit and any repair that just landed.

### Foreign release on the host

1. Run `renew registry --online`, which replaces both online keys and their secrets.
2. Read the foreign version and its number: the red check names it, and the `Only on the host` section of the build summary lists unknown recipes and withdrawals that exist only on the host.
3. Open one pull request in `ownmcp-integrations/registry` with `roots/<N+1>.root.json`, the withdrawal of the exact foreign version in `registry.json`, and a higher version of the real recipe if the foreign release used the same number. A pull request with the new root alone turns red, since `check.yml` compares it with the foreign release on the host.
4. Merge the pull request and [start a release](#starting-a-release).

### More than 14 days without a renewal

1. `sign.ts renew` refuses an expired `timestamp.json`.
2. [Start a release](#starting-a-release), which signs a new `timestamp.json`.

### Public address serves no signed state

1. `refresh.yml` stops in `state.ts check-renew` with `The public address serves no state that a reviewed root signed. A release repairs it.`
2. [Start a release](#starting-a-release).

## What turns red

All three workflows need the real root. `registry-workflows.yml` also needs the workflows in `ownmcp-integrations/registry`.

| Workflow | Starts | Red when |
| --- | --- | --- |
| `refresh.yml` in `ownmcp-integrations/registry` | Daily at 03:43 UTC, or by hand | The renewal or deployment fails, `targets.json` or `snapshot.json` has fewer than 60 days left, or the newest root has fewer than 120 days left. `expiry` runs even after a failed renewal or deployment and writes remaining device acceptance days to the summary. |
| `registry-state.yml` in `ownmcp/ownmcp`, job `registry verify` | Daily at 06:29 UTC, or by hand | The desktop reader rejects `https://registry.ownmcp.dev/1/`, `timestamp.json` is older than 3 days, `refresh.yml` had no green run for 3 days, or the certificate of `registry.ownmcp.dev` ends within 14 days. Only a run on `main` against `https://registry.ownmcp.dev/1/` opens or closes the issue `The public recipe registry`. Job `registry report` opens it and assigns it to `stickerdaniel`. The next green run on `main` against that address closes it. |
| `registry-workflows.yml` in `ownmcp/ownmcp` | Daily at 06:47 UTC, or by hand | The workflows on `main` of `ownmcp-integrations/registry` differ from `release/registry/workflows/` at the `OWNMCP_SHA` in `publish.yml`. It opens or updates the issue `Workflows of the recipe registry`, assigns it to `stickerdaniel`, and closes it when they match again. |

A failed `refresh.yml` turns `registry verify` red between 3 and 4 days after its last green run, which leaves at least 10 of the 14 days for a repair.
