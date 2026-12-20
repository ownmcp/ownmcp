import { dlopen, FFIType } from "bun:ffi";
import { existsSync, mkdirSync, readdirSync, writeSync } from "node:fs";
import path from "node:path";
import { type CredentialRef, Credentials, keyFor, removedWith } from "@ownmcp/mirror/credential";
import { makeEraser, ownedParts } from "@ownmcp/mirror/erase";
import { makeHandles, mirrorAcquire } from "@ownmcp/mirror/lifetime";
import { makeMirror, mirrorMigrations } from "@ownmcp/mirror/mirror";
import { makeRotator, type RotationStep, selected } from "@ownmcp/mirror/rotation";
import { exported } from "@ownmcp/mirror/snapshot";
import { selectedFrom } from "@ownmcp/mirror/storage";
import { volumeGrowth } from "@ownmcp/mirror/storage-authority";
import { storeName } from "@ownmcp/mirror/storage-doctor";
import { makeReclaimer, ownerAdmits } from "@ownmcp/mirror/storage-reclaim";
import { open } from "@ownmcp/mirror/store";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import { mirrorLayout, openFence, reclaimSecret } from "../src/daemon.ts";
import { marker, markerIn, migrationCopy, servicesAt, systemServices } from "./mirror-start.ts";

const [root, step, named, halt = "none", chosen] = Bun.argv.slice(2);
const account = named ?? "a";
const steps = ["seed", "rotate", "erase", "copy", "reclaim", "check", "clean"] as const;
if (root === undefined || !steps.some((known) => known === step)) {
  process.stderr.write(`usage: bun mirror-start-child.ts <installation> ${steps.join("|")} [account] [halt step] [selection id]\n`);
  process.exit(2);
}

const accounts = step === "seed" && named !== undefined ? named.split(",") : ["a", "b"];
const layout = mirrorLayout(root);

const killed = Effect.sync(() => {
  writeSync(1, `killed-after-${halt}\n`);
  if (process.platform === "win32") {
    const kernel = dlopen("kernel32.dll", { GetCurrentProcess: { args: [], returns: FFIType.i64 }, TerminateProcess: { args: [FFIType.i64, FFIType.u32], returns: FFIType.i32 } });
    kernel.symbols.TerminateProcess(kernel.symbols.GetCurrentProcess(), 9);
  }
  process.kill(process.pid, "SIGKILL");
});

const oldKey: CredentialRef = { purpose: "mirror", account: "a", generation: "g1" };
const newKey: CredentialRef = { purpose: "mirror", account: "a", generation: "g2" };
const refs: ReadonlyArray<CredentialRef> = [oldKey, newKey, { purpose: "mirror", account: "b", generation: "g1" }, { purpose: "mirror", account: "b", generation: "g2" }, { purpose: "journal", account: "fence", generation: "0" }];

const tagOf = (ref: CredentialRef) => Effect.map(Effect.flatMap(Credentials, (credentials) => credentials.lookup(ref)), (looked) => looked._tag);

const checked = Effect.gen(function* () {
  const fence = yield* openFence(root, "retained");
  const generation = (yield* selected(layout.directoryOf("a")))?.generation ?? "g1";
  const copy = migrationCopy(root, "b");
  return {
    selector: generation,
    a: yield* Effect.orElseSucceed(markerIn(root, "a", generation), () => undefined),
    b: yield* Effect.orElseSucceed(markerIn(root, "b", "g1"), () => undefined),
    keys: { g1: yield* tagOf(oldKey), g2: yield* tagOf(newKey) },
    stores: { g1: existsSync(layout.fileOf("a", "g1")), g2: existsSync(layout.fileOf("a", "g2")) },
    copies: [copy, `${copy}-wal`, `${copy}-shm`].filter((file) => existsSync(file)).length,
    intents: existsSync(layout.ledger) ? readdirSync(layout.ledger).length : 0,
    rotations: (yield* fence.rotations).map((row) => row.account),
  };
});

const cleaned = Effect.forEach(refs, (ref) => Effect.map(Effect.flatMap(Credentials, (credentials) => credentials.remove(ref)), (removed) => removed._tag));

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
  const removeCredential = removedWith(yield* Credentials);
  if (step === "rotate") {
    const growth = yield* volumeGrowth([root]);
    const rotator = makeRotator({ handles, fence, migrations: mirrorMigrations, directoryOf: layout.directoryOf, fileOf: layout.fileOf, growth, removeCredential, at: (at: RotationStep) => (at === halt ? killed : Effect.void) });
    yield* rotator.rotate(account, "g1", "g2");
  }
  if (step === "reclaim") {
    const reclaimer = makeReclaimer({
      root: { kind: "mirror", path: layout.root, storeName },
      secret: yield* reclaimSecret,
      ledger: layout.ledger,
      installation: root,
      lease: handles,
      owners: fence,
      selected: selectedFrom(layout.directoryOf, fence.lifetimes),
      usable: () => Effect.succeed(true),
      at: () => killed,
    });
    const selection = chosen ?? (yield* reclaimer.selections).find((entry) => entry.kind === "migrationCopy" && entry.account === account)?.id;
    if (selection !== undefined) yield* reclaimer.reclaim([selection], ownerAdmits);
  }
  if (step === "erase") {
    const eraser = makeEraser({ handles, fence, storeOf: layout.fileOf, directoryOf: layout.directoryOf, removeCredential, afterIntent: () => killed });
    yield* eraser.erase(account, "g1", ownedParts);
  }
});

const work = step === "check" ? Effect.map(checked, (report) => writeSync(1, `${JSON.stringify(report)}\n`)) : step === "clean" ? Effect.map(cleaned, (removed) => writeSync(1, `${JSON.stringify(removed)}\n`)) : step === "seed" ? seed : step === "copy" ? held : interrupted;

await Effect.runPromise(work.pipe(Effect.scoped, Effect.provide(process.env["OWNMCP_START_CREDENTIALS"] === "system" ? systemServices : servicesAt(root))));
