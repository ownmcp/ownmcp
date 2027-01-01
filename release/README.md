# Releases

An agent starts [`publish.yml`](../.github/workflows/publish.yml) twice for a version. The first start builds and tests the packages without a key. The second signs them, publishes them on GitHub and offers them to the apps. Freeze `main` from the first start until `release` of the second is green.

## Release a version

1. Merge the release pull request with its clearance, as [CONTRIBUTING.md](../CONTRIBUTING.md#changelog-fragments) describes.
2. Start two runs on `main`. The second one tests the same source, packaged with test roots, with Claude Code, Codex and two foreign readers of the store.

   ```sh
   gh workflow run publish.yml --repo ownmcp/ownmcp --ref main
   gh workflow run release.yml --repo ownmcp/ownmcp --ref main
   ```

3. When both are green, ask the owner whether this version may go out with the text in the summary of `publish.yml`. One yes covers one version with one text.
4. Start the release with the command in that summary. Its last value is the link to the yes.
5. Wait until `confirm` is green. Then the public address offers the version to new and to existing installations.
6. After the first release: read `https://ownmcp.dev/updates/metadata/timestamp.json` once a day from a machine outside GitHub, and tell the owner when it is older than 3 days or cannot be read. Apps refuse a file older than 14 days.

## Stop a broken version

Stop it at once, then tell the owner:

1. Cancel the release of that version and each `refresh.yml`, running or waiting, because the stop waits for them: `gh run cancel <run> --repo ownmcp/ownmcp`
2. Offer the last good version:

   ```sh
   gh workflow run publish.yml --repo ownmcp/ownmcp --ref main -f offer=<last good version>
   ```

3. If the release was cancelled or died, wait until its run has ended. Save the log for the owner, then delete the run:

   ```sh
   gh run view <run> --repo ownmcp/ownmcp --log > release-<run>.log &&
     gh run delete <run> --repo ownmcp/ownmcp
   ```

The stop is finished once `mark` is green and that run is deleted. Until then a rerun could still publish the version.

Apps with the broken version keep it until a higher version comes. A version that only repairs changes no store format, because people could otherwise not go back to the version before by hand. Each version contains every migration of each version that was ever offered, also of a stopped one, for each store and in the same order. Otherwise it cannot open the data of the people who had that version. `prepare` compares [`stores.json`](stores.json) with the one of each released version. The run moves "Latest" on GitHub and warns in the notes of each higher version.

Ask the owner for a new yes, and give its link as `yes`, for:

- each new version, also the repair, and one that you stopped before it was on GitHub: repeat its second start with the new yes
- each offer of a stopped version, also of one that you stopped before it reached the apps

An offer of a version that has not reached the apps yet takes the link to its first yes again.

The first version has no good one before it: skip step 2, remove its link from the website and release the next version. Its stop is finished once the run is deleted.

## When a run dies

For a new version:

| Red job | People see | Next step |
| --- | --- | --- |
| `prepare`, `build`, `collect` | nothing new | Rerun the failed jobs. If `main` has moved, start again at step 2. |
| `admit`, `attest`, `sign`, `read` | nothing new | Rerun all jobs. If `admit` is red, follow its message. If `main` has moved, start again at step 2. |
| `release` | nothing new, or the version on GitHub alone | Rerun all jobs. If the version is released already, start with `offer` and the same yes. Delete a [draft or a wrong tag](#delete-a-draft-or-a-tag) first. |
| `serve`, `deploy` | the version on GitHub alone | Rerun the failed jobs. If `serve` is red again, follow its message. If the run was cancelled and nobody stopped the version, start with `offer` and the same yes. |
| `confirm` | the version, up to 10 minutes late | Rerun the failed jobs, or stop the version. |
| `thanks` | the version | Rerun the failed jobs. |

For an offer:

| Red job | People see | Next step |
| --- | --- | --- |
| `admit`, `sign`, `read`, `serve`, `deploy`, `confirm` | the version before, or the offered one after `deploy` | Rerun the failed jobs. If the same job is red again, follow its message. |
| `mark` | the offered version in the apps, the broken one as "Latest" | Rerun the failed jobs at once. If `mark` names another version, [write the warning](#write-the-warning-by-hand) yourself. |

### Delete a draft or a tag

Never delete the tag of a published version.

```sh
gh release delete v<version> --repo ownmcp/ownmcp --yes
gh api -X DELETE repos/ownmcp/ownmcp/git/refs/tags/v<version>
```

### Write the warning by hand

Without this warning, a later offer of the broken version needs no yes. Put it at the top of its notes:

```md
> [!WARNING]
> Do not install OwnMCP <version>. Install OwnMCP <good version>.
```

## When the feed is red

[`refresh.yml`](../.github/workflows/refresh.yml) signs a new `timestamp.json` each day. [`registry-state.yml`](../.github/workflows/registry-state.yml) reads the public address each day, and a red check opens the issue `The public update feed`. Both start on their own with the first released version. Apps refuse the feed 14 days after the last refresh and keep running.

| Red | Next step |
| --- | --- |
| Any job of `refresh.yml` | `gh workflow run refresh.yml --repo ownmcp/ownmcp --ref main`. If the message names another step, follow it. |
| The public address offers no feed, in any job | Start `refresh.yml` again. If this repeats, compare the website's redirects with [Addresses](#addresses). If they are right, rerun the failed jobs of the release that has not reached the apps. If there is none, start `publish.yml` with `offer` and the last good version. |
| `updates verify`, `timestamp.json` is too old | Read the last run of `refresh.yml`. If no run started, enable both workflows, since GitHub pauses them after 60 quiet days: `gh workflow enable refresh.yml --repo ownmcp/ownmcp && gh workflow enable registry-state.yml --repo ownmcp/ownmcp`. |
| `updates verify`, another file ends within 120 days | Follow [New keys](#new-keys) without `--root` and `--online`. |
| `updates verify`, a package or its signature | Start `publish.yml` with `offer` and the current version. |
| `updates verify`, a root that `main` does not hold | Put its file back into `release/tuf/roots`. If no `renew updates` made it, the root key is stolen: tell the owner at once. |

## New keys

Follow [Replacing keys](registry/README.md#replacing-keys) with `renew updates --online`, or `--root` for a new root key, and merge the new files. Then start `publish.yml` with `offer` and the current version, which brings the keys to the apps.

## Addresses

The apps read `https://ownmcp.dev/updates/`. The website redirects it with the lines from `bun release/updates/addresses.ts`: packages to the GitHub release, the feed to GitHub Pages, which serves the branch `served`. Cloudflare sorts the lines, so no address may match two of them.
