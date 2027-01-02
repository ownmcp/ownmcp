# Licences

Each directory below holds its own `LICENSE` file with the stock text of its licence. A package directory under `apps/` or `packages/` also names that licence by its SPDX id in the `license` field of its `package.json`.

| Directory | Licence |
| --- | --- |
| `.github/` | Apache-2.0 |
| `api/` | Apache-2.0 |
| `apps/desktop/` | Elastic-2.0 |
| `apps/engine/` | Elastic-2.0 |
| `apps/extension/` | Elastic-2.0 |
| `docs/` | Apache-2.0 |
| `fixtures/` | Apache-2.0 |
| `packages/actions/` | Elastic-2.0 |
| `packages/bridge-sdk/` | Apache-2.0 |
| `packages/browser/` | Elastic-2.0 |
| `packages/contracts/` | Apache-2.0 |
| `packages/core/` | Elastic-2.0 |
| `packages/format/` | Apache-2.0 |
| `packages/front/` | Elastic-2.0 |
| `packages/icu/` | Elastic-2.0 |
| `packages/mirror/` | Elastic-2.0 |
| `packages/protocol/` | Apache-2.0 |
| `packages/sqlcipher/` | Elastic-2.0 |
| `packages/views/` | Elastic-2.0 |
| `release/` | Apache-2.0 |
| `scripts/` | Apache-2.0 |

The desktop app, the engine and the project's own integrations are under the Elastic License 2.0 (`Elastic-2.0`). Protocols, SDKs, file formats and templates are under the Apache License 2.0 (`Apache-2.0`). The files at the root of the repository are under Apache-2.0, with the text in `scripts/LICENSE`.

The string in `apps/engine/src/bridge/public-suffix-list.ts` is the unchanged Public Suffix List under the Mozilla Public License 2.0 (`MPL-2.0`), from https://publicsuffix.org/list/public_suffix_list.dat.

The lists of public members in `fixtures/conformance/whatsapp/` hold signatures from two npm packages under the MIT licence. `fixtures/conformance/whatsapp/NOTICE.md` names each list with its package and has the licence text.

The mouse movements in `packages/browser/pointer/movements.json` come from the AdSERP dataset under the Creative Commons Attribution 4.0 International licence (`CC-BY-4.0`). `packages/browser/pointer/NOTICE.md` names the authors, the source and the changes.

The directories that authors build against (`packages/format`, `packages/contracts`, `packages/protocol`, `packages/bridge-sdk`, `packages/app-format`, `fixtures/` and `skills/`) import no directory that executes (`apps/*`, `packages/core`, `packages/actions`, `packages/front`, `packages/mirror`, `packages/browser` and `packages/views`). `bun run check:boundaries` fails when this rule breaks, when an author-facing package does not install on its own once packed, and when a directory, its `LICENSE` file, its manifest and this table disagree. In author-facing source, a file loads code through `import` with a literal path or through `require` with one string literal. No binding or property access there is named `require`, and no file there loads `node:module`.
