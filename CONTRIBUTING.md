# Contributing

When you submit a contribution to this repository, you agree that OwnMCP may use, modify, copy and redistribute your contribution under terms of OwnMCP's choice.

## Tests

Run the unit tests with `bun run test` from the repository root. The command runs the test files in four processes, and an explicit `--parallel` after the command takes precedence. The command gives each test a default of 60,000 ms. A test or a file can set its own timeout, and an explicit `--timeout` after the command takes precedence over the default. `bun run test ./<file>` runs one file, and `bun run test <part>` runs every file whose path contains the part, with or without a leading `./`. In the folder of a package, `bun run test <file>` runs the tests of that package with the same default. From another subdirectory, run `bun run --cwd <absolute-repository-root> test contracts` to run the tests whose path contains `contracts`. A direct `bun test` gets Bun's default of 5,000 ms. The type check, the lint and `bun run test` leave out the folder `scratch` at the repository root. Run a test file there with `bun test --timeout 60000 ./scratch/<file>`.

## Pull request checks

GitHub may skip `pull_request_target` for a branch whose name looks like a commit SHA, so `attribution` and `changelog` never appear and the pull request cannot merge. Push the branch under another name and open a new pull request from it.

## Changelog fragments

The author of a pull request with a `feat`, `fix` or `perf` title, or a breaking one (`type!:`), adds one fragment for each published package that the pull request changes. A pull request with the scope `deps` needs none.

| Package | Paths | Fragment | Changelog |
| --- | --- | --- | --- |
| `desktop`, the desktop app with its engine | `apps/desktop/`, `apps/engine/`, `packages/`, `package.json`, `bun.lock` | `changelog.d/desktop/<PR number>.<type>.md` | [`apps/desktop/CHANGELOG.md`](apps/desktop/CHANGELOG.md) |

`<type>` is the type of the title: `feat`, `fix`, `perf` or `breaking`. The fragment holds one line of at most 90 characters that says what changes for a user, and ends in a newline. The file name carries the number of the pull request that adds it. The text names no pull request, because the version bump adds the link and the author. A fragment stays in `changelog.d/` until that bump.

In a version bump, run `bun scripts/changelog.ts fold <package> <version>` to fold the fragments into the changelog. `bun scripts/changelog.ts notes <package> <version>` prints the release notes of that version.
