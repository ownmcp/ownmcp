# Contributing

When you submit a contribution to this repository, you agree that OwnMCP may use, modify, copy and redistribute your contribution under terms of OwnMCP's choice.

## Tests

Run the unit tests with `bun run test` from the repository root. The command runs the test files in four processes, and an explicit `--parallel` after the command takes precedence. The command gives each test a default of 60,000 ms. A test or a file can set its own timeout, and an explicit `--timeout` after the command takes precedence over the default. `bun run test ./<file>` runs one file, and `bun run test <part>` runs every file whose path contains the part, with or without a leading `./`. In the folder of a package, `bun run test <file>` runs the tests of that package with the same default. From another subdirectory, run `bun run --cwd <absolute-repository-root> test contracts` to run the tests whose path contains `contracts`. A direct `bun test` gets Bun's default of 5,000 ms. The type check, the lint and `bun run test` leave out the folder `scratch` at the repository root. Run a test file there with `bun test --timeout 60000 ./scratch/<file>`.

## Updates of SQLCipher

`packages/mirror/segments.ts` rewrites a record of the search index that only SQLite describes. Before you update SQLCipher in `packages/sqlcipher`, run `bun run test packages/mirror/segments.test.ts` with the new version. If the test `has the one format that OwnMCP can rewrite` fails, the record has a new format, so change `segments.ts` first.

## Pull request checks

GitHub may skip `pull_request_target` for a branch whose name looks like a commit SHA, so `attribution` and `changelog` never appear and the pull request cannot merge. Push the branch under another name and open a new pull request from it.

## Breaks of an action

`api/actions.json` holds the input and the output of each action. CI is red when an action breaks against the newest release, such as an output field that is gone or a new value in an answer. Scripts and assistants of a user can depend on both.

The author of a pull request with such a break runs `bun scripts/action-schema.ts --accept <PR number>` and commits `api/breaks/<newest release>/<PR number>.txt`. The file has one line for each break, with the name of the action. It accepts these lines only, so a later break of the same action needs its own file. A line without a break is red too. A later pull request can shift the numbers in the lines of another file. The same command then removes the stale lines from the other files of this release, deletes a file that is empty after that, and prints both. Commit these changes with your own file.

After a release the comparison starts from the new tag. Files of older releases accept nothing from then on, and anyone may delete them. A pull request that is still open then needs a file for the new release.

Use a breaking title (`type!:`) and its changelog fragment only when a user can notice the break.

## Changelog fragments

The author of a pull request with a `feat` or `fix` title, or a breaking one (`type!:`), adds one fragment for each published package that the pull request changes. A pull request with the scope `deps` needs none.

| Package | Paths | Fragment | Changelog |
| --- | --- | --- | --- |
| `desktop`, the desktop app with its engine | `apps/desktop/`, `apps/engine/`, `packages/`, `package.json`, `bun.lock` | `changelog.d/desktop/<PR number>.<type>.md` | [`apps/desktop/CHANGELOG.md`](apps/desktop/CHANGELOG.md) |

`<type>` is the type of the title: `feat`, `fix` or `breaking`. The fragment holds one line of at most 90 characters that says what changes for a user, and ends in a newline. The file name carries the number of the pull request that adds it. The text names no pull request, because the release pull request adds the link. A fragment stays in `changelog.d/` until its release.

Run the check before you open the pull request with `bun scripts/changelog.ts local origin/main HEAD "<title>" <PR number>`. For a train, add the numbers of its pull requests.

The pull request `chore(release): Release vX.Y.Z` from the branch `release/next` holds the next release. GitHub Actions updates it after each merge with a new fragment and overwrites every other commit on its branch.

The `changelog` check of that pull request is red until a maintainer clears the release: run `bun scripts/changelog.ts clearance desktop` on `release/next` and merge the output to `main` as `release/cleared.json`. A new fragment changes the release, so it needs a new clearance.

GitHub starts no checks when GitHub Actions opens or updates that pull request, or when the clearance reaches `main`. Close the pull request and reopen it once the clearance is on `main`. The checks then start.
