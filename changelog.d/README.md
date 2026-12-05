# Changelog fragments

A pull request with a `feat`, `fix` or `perf` title, or a breaking one (`type!:`), adds one fragment for each published package it changes. The scope `deps` needs none.

| Package | Paths that count as a change | Fragment | Changelog |
| --- | --- | --- | --- |
| `desktop`, the desktop app with its engine | `apps/desktop/`, `apps/engine/`, `packages/` | `changelog.d/desktop/<PR number>.<type>.md` | [`apps/desktop/CHANGELOG.md`](../apps/desktop/CHANGELOG.md) |

`<type>` is `feat`, `fix`, `perf` or `breaking`, the type of the title. The fragment holds one line of at most 90 characters, ending in a newline, that says what changes for a user. It names no PR: the version bump adds the PR link and the author.

The `changelog` check fails a pull request without its fragments, a malformed fragment and a changelog entry over 90 characters. The version bump runs `bun scripts/changelog.ts fold <package> <version>`, which folds the fragments into the changelog and deletes them. `bun scripts/changelog.ts notes <package> <version>` prints the release notes of that version.
