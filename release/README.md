# Releases

An agent releases the desktop app with [`publish.yml`](../.github/workflows/publish.yml). The first start builds and tests the packages without any key. The second start signs these packages, publishes them on GitHub and then offers them to the apps. `main` stays frozen from the first start until `admit` of the second one is green.

## Release a version

1. Merge the release pull request with its clearance, as [CONTRIBUTING.md](../CONTRIBUTING.md#changelog-fragments) describes.
2. Start two runs on the frozen `main`:
   - the build: `gh workflow run publish.yml --repo ownmcp/ownmcp --ref main`
   - the checks with Claude Code, Codex and two foreign readers of the store: `gh workflow run release.yml --repo ownmcp/ownmcp --ref main`. They prove the same source, packaged with test roots.
3. Once both runs are green, ask the owner whether this version may go out with the text in the summary of the build. One yes covers one version with one text.
4. Start the release with the command in the summary. Replace the last value with the link to the yes.
5. Read `confirm`. It is green once the public address offers the version to a new device and to one that knows the version before.

A new version always needs a yes. No agent guesses it from a green run.

## Stop a broken version

An agent stops a broken version at once and tells the owner. If a release still runs, cancel it first with `gh run cancel <run> --repo ownmcp/ownmcp`, because the stop waits for it:

```sh
gh workflow run publish.yml --repo ownmcp/ownmcp --ref main -f offer=<last good version>
```

Apps that have not installed the broken version no longer get it. An app that has installed it needs a higher version. The run moves "Latest" on GitHub and puts a warning into the notes of each higher version.

Two steps need the yes of the owner, with the link to it as `yes`:

- a new version, also the one that repairs the broken one
- an offer of a stopped version, which has the warning in its notes

The first version has no version before it. Remove its link from the website and release the next version.

## When a run dies

| Red job | People see | Next step |
| --- | --- | --- |
| `prepare`, `build`, `collect` | nothing new | Rerun the failed jobs. After a change on `main`, start again without input. |
| `admit`, `attest`, `sign`, `read` | nothing new | Rerun all jobs. When `admit` names another commit on `main`, start again without input and ask again. When it names a feed that was signed since, follow its message. |
| `release` | nothing new, the tag may exist | Rerun all jobs, because a rerun of `release` alone always stops. If the log names a draft, delete the draft first: `gh release delete v<version> --repo ownmcp/ownmcp --yes`. If the tag names another commit, delete the tag first: `gh api -X DELETE repos/ownmcp/ownmcp/git/refs/tags/v<version>`. Leave the tag of a published version. |
| `serve`, `deploy` | the new version on GitHub, the old one in the apps | Rerun the failed jobs. If `serve` names a newer feed, start with `offer` and the version from the message. |
| `confirm` | the new version, up to 10 minutes late | Rerun the failed jobs, or stop the version. |
| `thanks` | the new version, everything is done for users | Rerun the failed jobs. |
| `mark` | the good version in the apps, the broken one as "Latest" on GitHub | Rerun the failed jobs at once. A later offer needs the yes only for a version whose notes have the warning. When `mark` names another served version, put this at the top of the notes of the broken version by hand: `> [!WARNING]`, and in the next line `> Do not install OwnMCP <version>. Install OwnMCP <good version>.` |

`offer` of a version that no app was offered yet needs the link to its yes again. After a stop, the yes for a version that had not reached the apps no longer counts: ask again.

## New keys

Follow [Replacing keys](registry/README.md#replacing-keys) with `renew updates`, merge the new files, then start `publish.yml` with `offer` and the current version. The apps take the new keys with that feed.

## Addresses

The apps read `https://ownmcp.dev/updates/`. The website leads that address on with the two lines that `bun release/updates/addresses.ts` prints: packages to the GitHub release, the feed to GitHub Pages, which serves the branch `served`.
