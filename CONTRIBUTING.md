# Contributing

When you submit a contribution to this repository, you agree that OwnMCP may use, modify, copy and redistribute your contribution under terms of OwnMCP's choice.

## Tests

Run the unit tests with `bun run test` from the repository root. The command gives each test a default of 60,000 ms. A test or a file can set its own timeout, and an explicit `--timeout` after the command takes precedence over the default. From a subdirectory, run `bun run --cwd <absolute-repository-root> test contracts` to run the tests whose path contains `contracts`. A direct `bun test` gets Bun's default of 5,000 ms.

## Pull request checks

GitHub may skip `pull_request_target` for a branch whose name looks like a commit SHA, so `attribution` and `changelog` never appear and the pull request cannot merge. Push the branch under another name and open a new pull request from it.

## Licence texts

Each package holds `licences.txt` with the licences of all software of others in it. `scripts/release/licences.ts` writes the file while the package builds, and `bun run e2e:installed` checks it in the installed app. The list of allowed licences is `allowed` in `scripts/release/licence-parts.ts`.

The texts for Bun, the Rust standard library, NSIS, ICU, the logos and crates without a licence file are in `scripts/release/licences/`. A new version of one of them stops the build. Then run `bun scripts/release/licence-collect.ts <work directory> <name>`, with the name `bun`, `rust`, `others` or `crates`, and commit the changed file. The command needs `git`, `cargo`, `unzip` and the network.

When you add a file from others to `apps/` or `packages/`, name its part in `covers` in `scripts/release/licences.ts`.

## Changelog fragments

The author of a pull request with a `feat`, `fix` or `perf` title, or a breaking one (`type!:`), adds one fragment for each published package that the pull request changes. A pull request with the scope `deps` needs none.

| Package | Paths | Fragment | Changelog |
| --- | --- | --- | --- |
| `desktop`, the desktop app with its engine | `apps/desktop/`, `apps/engine/`, `packages/`, `package.json`, `bun.lock` | `changelog.d/desktop/<PR number>.<type>.md` | [`apps/desktop/CHANGELOG.md`](apps/desktop/CHANGELOG.md) |

`<type>` is the type of the title: `feat`, `fix`, `perf` or `breaking`. The fragment holds one line of at most 90 characters that says what changes for a user, and ends in a newline. The file name carries the number of the pull request that adds it. The text names no pull request, because the version bump adds the link and the author. A fragment stays in `changelog.d/` until that bump.

In a version bump, run `bun scripts/changelog.ts fold <package> <version>` to fold the fragments into the changelog. `bun scripts/changelog.ts notes <package> <version>` prints the release notes of that version.
