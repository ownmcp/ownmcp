# Recipe Registry

## State today

`release/registry/root.json` is a placeholder. The root ceremony has not happened yet. No registry is public. No YubiKey command in this document has been tried with a real YubiKey.

| Works today with test keys | Blocked until the real root is on `main` of `ownmcp/ownmcp` |
| --- | --- |
| Tests in `release/registry/` | `check.yml`, `publish.yml`, and `refresh.yml` in `ownmcp-integrations/registry` (require matching `release/registry/root.json`) |
| Local drill with `scripts/release/registry-drill.ts` | Secrets in `registry-publish` and `registry-refresh` (created in the ceremony) |
| `release/registry/root.ts` (`prepare`, `join`, `check`) with 3 P-256 keys and 2 Ed25519 keys from `openssl` | First release |
| | `registry verify` in `.github/workflows/registry.yml` against `https://registry.ownmcp.dev/1/` |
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
| `root.ts` | Prepares (`prepare`), joins (`join`), and verifies (`check`) root files and detects unreviewed roots. |
| `root.json` | Placeholder for the signed `1.root.json` shipped in the app. |
| `workflows/` | Workflow templates `check.yml`, `publish.yml`, and `refresh.yml` for `ownmcp-integrations/registry`. |
| `*.test.ts`, `keys.fixture.ts` | Tests and test-key fixtures. |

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
| Root (3 keys, 2 needed) | ECDSA P-256 on YubiKey slot `9c` | `N.root.json` | 2 years |
| Recipes | Ed25519 | `targets.json`, `snapshot.json` | 365 days |
| Freshness | Ed25519 | `timestamp.json` | 14 days |

## Making the first root

This ceremony creates the real root keys and online keys. No YubiKey command in this document has been tried with a real YubiKey.

1. Generate a P-256 key in slot `9c` on each of 3 YubiKeys with touch policy `always` and a separate PIN. Export the 3 public keys as PEM.
2. Generate 2 Ed25519 key pairs for `recipes` and `freshness`. Export the 2 public keys as PEM. Keep the 2 private keys as PEM until they are in the environments.
3. Prepare `<directory>/1.root.body` and `<directory>/1.root.unsigned.json`. The command prints the SHA-256 of each root key:

   ```sh
   bun release/registry/root.ts prepare <directory> 1 <root1.pem> <root2.pem> <root3.pem> <recipes.pem> <freshness.pem>
   ```

4. Plug in each YubiKey before signing. Compare its SHA-256 against the 3 printed values *(not tried with a real YubiKey; flags come from Yubico's `ykman` guide)*:

   ```sh
   ykman piv keys export --verify --format DER 9c - | openssl dgst -sha256
   ```

   `--verify` asks for the PIN and a touch to prove the key in slot `9c` signs. Confirm 3 different hashes matching `Root key 1` through `Root key 3`.
5. Sign `<directory>/1.root.body` with 2 YubiKeys using ECDSA P-256 and SHA-256 *(not tried with a real YubiKey)*:

   ```sh
   yubico-piv-tool -a verify-pin --sign -s 9c -H SHA256 -A ECCP256 -i <directory>/1.root.body -o one.sig
   ```

   Repeat with a second YubiKey to write `two.sig`.
6. Join the 2 signatures into `<directory>/1.root.json`:

   ```sh
   bun release/registry/root.ts join <directory> 1 one.sig two.sig
   ```

   `join` checks both signatures and writes `<directory>/1.root.json`. It refuses non-canonical key forms and unreadable expiry dates. It prints the 3 root key hashes again.
7. Commit `<directory>/1.root.json` as `release/registry/root.json` on `main` of `ownmcp/ownmcp` *(needs the real root)*.
8. Put both private keys as PEM into the environment secrets named in the settings table below and delete the private key files *(needs the real root)*.

## Settings of the registry repository

Apply these settings in `ownmcp-integrations/registry` before the first release. Adding the environment secrets needs the real root ceremony.

| Setting | Configuration |
| --- | --- |
| Branch rule for `main` | Pull request required, check `check` required, branch up to date before merge, squash merge only, no bypass. |
| Branch rule for `served` | No force push, no deletion. |
| Environment `registry-publish` | Branch `main` only, 1 required reviewer, no admin bypass, "Prevent self-review" off. Secrets: `REGISTRY_RECIPES_KEY`, `REGISTRY_FRESHNESS_KEY` *(needs the real root ceremony)*. |
| Environment `registry-refresh` | Branch `main` only, no reviewer. Secret: `REGISTRY_FRESHNESS_KEY` *(needs the real root ceremony)*. |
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
4. `sign` installs zero packages and re-checks that the newest signed state did not move. It rebuilds `recipes.json` with `bytes.ts`, checks its SHA-256 against `build`, signs, and pushes to `served`. `build again` starts a new `publish.yml` run on `main` if another release landed first.
5. `deploy` uploads `served` to GitHub Pages. `verify` runs `apps/desktop/crates/trust/examples/check.rs` against `https://registry.ownmcp.dev/1/` up to 30 times, 30 seconds apart, until the SHA-256 matches.

### Release rules

- Name, origin, sign-in request, and version-step rules apply against `HEAD^1` and against the newest signed state (the host or `served`, including a signed release not yet deployed). Withdrawing the served version lifts those checks for the served version only.
- `accountsWait` needs a new plain-text reason each time the sign-in request changes again (`AccountsWaitRepeated` otherwise).
- `roots/1.root.json` must equal `release/registry/root.json` at `OWNMCP_SHA` byte for byte.
- Every root file must equal the exact output of `root.ts join`.
- A reviewed root cannot change or leave `roots/` (`RootChanged`).
- Any valid root on the host or on `served` that is absent from `roots/` stops `check.yml`, `publish.yml`, and `refresh.yml`. Start `publish.yml` again on `main` if the run is older than that root. Restore the root file in `roots/` otherwise.
- Withdrawing a recipe's own version without a higher version switches its integration off until a next version. Keep its entry in `registry.json` (`RecipeMissing` otherwise). Keep `recipes/<id>/recipe.json` and `recipes/<id>/icon.svg` in `main` (`FilesMissing` otherwise).

### What to read before an approval

1. Read every change in `.github/` since the last release. A changed `publish.yml` controls the summary, and no script inside it can protect it.
2. Check the summary for `No reviewed root vouches for the state on the host. The release was not compared with it.` Find the cause before approving.
3. Check each withdrawal reason (quoted in backticks), each `sameId` declared `read` (quoted in backticks), each `accountsWait` plain-text reason, each recipe's `Changed values` diff, and the `Roots` list (file name, SHA-256, expiry).

## Stolen or lost key: issuing a new root

Every rotation needs the real root keys. No YubiKey command in this document has been tried with a real YubiKey.

### Incident actions

| Incident | Action |
| --- | --- |
| Lost or stolen `recipes` key | Issue root `N+1` with a new `recipes` key, update `REGISTRY_RECIPES_KEY` in `registry-publish`, merge `roots/<N+1>.root.json`, and approve or run `publish.yml` on `main`. Follow [Foreign release on the host](#foreign-release-on-the-host) if the thief published a release. |
| Lost or stolen `freshness` key | Issue root `N+1` with a new `freshness` key, update `REGISTRY_FRESHNESS_KEY` in `registry-publish` and `registry-refresh`, merge `roots/<N+1>.root.json`, and approve or run `publish.yml` on `main`. |
| Stolen online key signed a far-future version | `check.yml`, `publish.yml`, and `refresh.yml` stop while the served version is not lower than the current second and tell you to check the runner clock, wait, or replace the key with a new root. Issue root `N+1` replacing the stolen key, update its secret, merge `roots/<N+1>.root.json`, and approve or run `publish.yml`. Devices drop stored version numbers for the replaced role under the new root, and the next release passes. |
| 1 root key lost or stolen | Issue root `N+1` without that key, signed by the 2 surviving root keys. |
| 2 root keys lost or stolen | Lost: no root `N+1` is possible, installed recipes keep running, and the app needs a new version with another first root and another address. Stolen: take the same steps and remove `/1/` from the host at once. |

### Rotating to root `N+1`

Root `N+1` needs 2 signatures from its own root keys and 2 signatures from root `N`'s keys. Put `N.root.json` in `<directory>` before running `join`.

1. Generate replacement keys: a new Ed25519 pair for an online key, or a new P-256 key in slot `9c` of a replacement YubiKey with touch policy `always` and a separate PIN.
2. Prepare `<directory>/<N+1>.root.body` and `<directory>/<N+1>.root.unsigned.json`:

   ```sh
   bun release/registry/root.ts prepare <directory> <N+1> <root1.pem> <root2.pem> <root3.pem> <recipes.pem> <freshness.pem>
   ```

3. Verify each YubiKey hash with `ykman piv keys export --verify --format DER 9c - | openssl dgst -sha256` *(not tried with a real YubiKey)*.
4. Sign `<directory>/<N+1>.root.body` with the required YubiKeys *(not tried with a real YubiKey)*:

   ```sh
   yubico-piv-tool -a verify-pin --sign -s 9c -H SHA256 -A ECCP256 -i <directory>/<N+1>.root.body -o one.sig
   ```

   Two surviving root keys satisfy both thresholds when rotating online keys or replacing 1 root key. Replacing 2 root keys needs 3 signatures (2 from root `N` and 2 from root `N+1`).
5. Join the signatures with `N.root.json` in `<directory>`:

   ```sh
   bun release/registry/root.ts join <directory> <N+1> one.sig two.sig [three.sig]
   ```

6. Commit `<directory>/<N+1>.root.json` to `roots/<N+1>.root.json` in `ownmcp-integrations/registry` via pull request.

## Repairs

These repairs run in `ownmcp-integrations/registry` and need the real root.

### Foreign release on the host

1. Issue root `N+1` with a new `recipes` key (and a new `freshness` key if both online keys were exposed). Update the environment secrets.
2. Withdraw the exact foreign version in `registry.json`. Raise the real recipe version if the foreign release used the same number.
3. Read the `Only on the host` section of the build summary. It lists unknown recipes and withdrawals that exist only on the host.
4. Merge and approve `publish.yml`.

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
| `registry.yml` in `ownmcp/ownmcp`, job `registry verify` | By hand | The desktop reader rejects `https://registry.ownmcp.dev/1/`, or `timestamp.json` is older than 3 days. |
| `registry-workflows.yml` in `ownmcp/ownmcp` | By hand | The workflows on `main` of `ownmcp-integrations/registry` differ from `release/registry/workflows/` at the `OWNMCP_SHA` in `publish.yml`. It opens or updates the issue `Workflows of the recipe registry`, and closes it when they match again. |
