import { mkdirSync } from "node:fs";
import path from "node:path";
import { keyFor } from "@ownmcp/mirror/credential";
import { makeEraser, ownedParts } from "@ownmcp/mirror/erase";
import { makeHandles, mirrorAcquire } from "@ownmcp/mirror/lifetime";
import { makeMirror, mirrorMigrations } from "@ownmcp/mirror/mirror";
import { makeRotator, type RotationStep } from "@ownmcp/mirror/rotation";
import { exported } from "@ownmcp/mirror/snapshot";
import { selectedFrom } from "@ownmcp/mirror/storage";
import { volumeGrowth } from "@ownmcp/mirror/storage-authority";
import { storeName } from "@ownmcp/mirror/storage-doctor";
import { makeReclaimer } from "@ownmcp/mirror/storage-reclaim";
import { open } from "@ownmcp/mirror/store";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import { mirrorLayout, openFence } from "../src/daemon.ts";
import { marker, migrationCopy, removedKey, servicesAt } from "./mirror-start.ts";

const [root, step, account = "a", halt = "none"] = Bun.argv.slice(2);
const steps = ["seed", "rotate", "erase", "copy", "reclaim"] as const;
if (root === undefined || !steps.some((known) => known === step)) {
  process.stderr.write(`usage: bun mirror-start-child.ts <installation> ${steps.join("|")} [account] [halt step]\n`);
  process.exit(2);
}

const accounts = ["a", "b"] as const;
const layout = mirrorLayout(root);

const killed = Effect.sync(() => {
  process.stdout.write(`killed-after-${halt}\n`);
  process.kill(process.pid, "SIGKILL");
});

const seed = Effect.gen(function* () {
  for (const name of accounts) {
    yield* Effect.scoped(
      Effect.gen(function* () {
        const file = layout.fileOf(name, "g1");
        mkdirSync(path.dirname(file), { recursive: true });
        const key = yield* keyFor({ purpose: "mirror", account: name, generation: "g1" }, "fresh");
        const sql = yield* open({ path: file, key, identity: name, generation: "fresh", migrations: mirrorMigrations });
        const mirror = yield* makeMirror().pipe(Effect.provideService(SqlClient.SqlClient, sql));
        yield* mirror.put(marker(name));
      }),
    );
  }
  mkdirSync(path.dirname(layout.fence), { recursive: true });
  const fence = yield* openFence(root, "fresh");
  for (const name of accounts) yield* fence.registered(name, "g1");
});

const held = Effect.gen(function* () {
  const key = yield* keyFor({ purpose: "mirror", account, generation: "g1" }, "retained");
  const copy = migrationCopy(root, account);
  yield* Effect.scoped(Effect.flatMap(open({ path: layout.fileOf(account, "g1"), key, identity: account, generation: "retained", migrations: mirrorMigrations }), (sql) => exported(sql, copy, key)));
  const sql = yield* open({ path: copy, key, identity: account, generation: "retained", migrations: mirrorMigrations });
  const mirror = yield* makeMirror().pipe(Effect.provideService(SqlClient.SqlClient, sql));
  yield* mirror.put({ ...marker(account), id: "copy-write" });
  yield* killed;
});

const interrupted = Effect.gen(function* () {
  const fence = yield* openFence(root, "retained");
  const rows = yield* fence.lifetimes;
  const handles = yield* makeHandles({ fence, accounts: rows.map((row) => [row.account, row.generation] as const), acquire: mirrorAcquire(layout.fileOf) });
  const removeCredential = removedKey(root);
  if (step === "rotate") {
    const growth = yield* volumeGrowth([root]);
    const rotator = makeRotator({ handles, fence, migrations: mirrorMigrations, directoryOf: layout.directoryOf, fileOf: layout.fileOf, growth, removeCredential, at: (at: RotationStep) => (at === halt ? killed : Effect.void) });
    yield* rotator.rotate(account, "g1", "g2");
  }
  if (step === "reclaim") {
    const reclaimer = makeReclaimer({
      root: { kind: "mirror", path: layout.root, storeName },
      secret: new Uint8Array(32),
      ledger: layout.ledger,
      installation: root,
      lease: handles,
      owners: fence,
      selected: selectedFrom(layout.directoryOf, fence.lifetimes),
      usable: () => Effect.succeed(true),
      at: () => killed,
    });
    const selection = (yield* reclaimer.selections).find((entry) => entry.kind === "migrationCopy" && entry.account === account);
    if (selection !== undefined) yield* reclaimer.reclaim([selection.id]);
  }
  if (step === "erase") {
    const eraser = makeEraser({ handles, fence, storeOf: layout.fileOf, directoryOf: layout.directoryOf, removeCredential, afterIntent: () => killed });
    yield* eraser.erase(account, "g1", ownedParts);
  }
});

await Effect.runPromise((step === "seed" ? seed : step === "copy" ? held : interrupted).pipe(Effect.scoped, Effect.provide(servicesAt(root))));
