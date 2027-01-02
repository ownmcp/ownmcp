# The lock of a bridge library

A bridge can need npm packages on the user's device. A maintainer writes their lock at release time:

```sh
bun release/bridge-lock.ts resolve <folder of a package.json>
bun release/bridge-lock.ts write <bridges file> <lock file>
```

The bridges file names each bridge with its pin, its `capabilities.json` and the folder of its packages. The packages have to hold the `library` that the capabilities name, in that version. A bridge whose capabilities name no library has no packages, and the lock says `"library": false`. OwnMCP then fetches nothing for it, and each `require` of a package answers with `MODULE_NOT_FOUND`.

`resolve` writes the `package-lock.json` as npm 12.2.3 does. `write` fetches each archive and records its address, size and SHA-512.

## Imports that stop the release

Bun looks for an imported package in every folder above the library too. A package that lies there by chance would run inside OwnMCP. So `write` reads each JavaScript file of the archives, for each target, and stops with the file and each place at:

- an import that leads outside the tree, or to a file other than `.js`, `.cjs`, `.mjs` and `.json`. Built-in modules are fine.
- `import()`, `require()` and `process.getBuiltinModule()` of a computed name. A `require` that goes on under another name counts too, such as `const load = require` or `require.call(null, "fs")`, because its names are hidden then.
- an import of a package that Bun replaces with its own code. The list is in `apps/engine/src/bridge/replaced.ts`.
- `eval`, `Function`, `Worker`, `_compile` and `node:vm`. A call of `x.constructor(...)` counts as `Function`, also when it copies an object.
- `node:child_process`, `node:cluster`, `process.execve`, `Bun.spawn`, `Bun.spawnSync` and `Bun.$`, because a new process answers each `require` from every folder above it. `Bun.cron`, `Bun.openInEditor`, `Bun.WebView`, `Bun.ModuleGraph` and `Bun.plugin` run or find code past that rule as well. The module `bun` counts too, and so does each use of `Bun` that hides which member is called, such as `start(Bun)` or `Bun[name]`. `typeof Bun`, a member such as `Bun.version` and a check whether `Bun` is there, such as `if (globalThis.Bun)`, are fine. `BUN_BE_BUN` and `BUN_OPTIONS` also stop the release: with them OwnMCP itself runs any file as a new process.
- the network (`network`), because a bridge reaches it through `fetch` and `webSocket` of its `Host` alone: modules such as `node:net`, `node:http` and `node:dns`, the globals `fetch`, `WebSocket`, `EventSource` and `XMLHttpRequest`, and members of `Bun` such as `Bun.fetch`, `Bun.connect` and `Bun.sql`. A `fetch` that the file declares or imports itself is fine, and so are `host.fetch(...)`, `typeof fetch` and `if (globalThis.fetch)`.
- `dlopen`, `bun:ffi`, the `loadExtension` of a SQLite database and `Database.setCustomSQLite`, because they run native code from any path.
- a syntax error. Octal numbers and escapes of CommonJS are fine.

`write` leaves a `require` of a written name alone. The process that runs the library answers it from the tree or with `MODULE_NOT_FOUND`.

The check reads the names that the code writes out, also in a pattern such as `const { "eval": run } = globalThis`. A member that is computed itself, such as `globalThis["re" + "quire"]`, passes.

## Known places

A maintainer can allow one place in the bridges file, after reading what happens there:

```json
"known": [{ "file": "node_modules/lib/index.js", "sha256": "<of that file>", "kind": "Function", "places": 1 }]
```

`write` names the kind, the number and the line and column of each place. A changed file or another number of places stops the release again. An import that leads outside the tree can never be a known place.

## What this check does not prove

The check finds accidents and careless updates. It is no proof that a library is harmless. JavaScript can hide a call from every parser, for example `const F = x.constructor; new F(text)`. Two other things cover that case: the lock pins every byte, and a maintainer reads each update of a library before writing a new lock.
