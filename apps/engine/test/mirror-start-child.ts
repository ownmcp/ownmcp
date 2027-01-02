import { dlopen, FFIType } from "bun:ffi";
import { existsSync, mkdirSync, readdirSync, writeSync } from "node:fs";
import path from "node:path";
import { DataClass } from "@ownmcp.dev/contracts/account-data";
import { makeCaptures } from "@ownmcp.dev/mirror/capture";
import type { Carrier } from "@ownmcp.dev/mirror/carrier";
import { type CredentialRef, Credentials, keyFor, removedWith } from "@ownmcp.dev/mirror/credential";
import { makeEraser, ownedParts } from "@ownmcp.dev/mirror/erase";
import type { CaptureOwner } from "@ownmcp.dev/mirror/fence";
import { makeHandles, mirrorAcquire } from "@ownmcp.dev/mirror/lifetime";
import { makeMirror, mirrorMigrations } from "@ownmcp.dev/mirror/mirror";
import { makeRotator, type RotationStep, selected } from "@ownmcp.dev/mirror/rotation";
import { exported } from "@ownmcp.dev/mirror/snapshot";
import { selectedFrom } from "@ownmcp.dev/mirror/storage";
import { volumeGrowth } from "@ownmcp.dev/mirror/storage-authority";
import { storeName } from "@ownmcp.dev/mirror/storage-doctor";
import { makeReclaimer, ownerAdmits } from "@ownmcp.dev/mirror/storage-reclaim";
import { open } from "@ownmcp.dev/mirror/store";
import { Context, Effect, Layer } from "effect";
import type { Reactivity } from "effect/reactivity";
import { SqlClient } from "effect/sql";
import { layerAccountRegistry } from "../src/account-registry.ts";
import { AccountRegistry, unreadRegistry } from "../src/accounts.ts";
import { type MirrorPlace, openFence, reclaimSecret, stores } from "../src/daemon.ts";
import { mirrorLayout } from "../src/mirror-layout.ts";
import { DeviceStores, journalFile, layerPlatform, settingsFile } from "../src/platform.ts";
import { fileCredentials, joined, loaded, recordedSite, journalServicesAt, marker, markerIn, migrationCopy, nativeCarrier, placeAt, servicesAt, systemServices } from "./mirror-start.ts";

const [root, step, named, halt = "none", chosen] = Bun.argv.slice(2);
const account = named ?? "a";
const steps = ["enrol", "seed", "connect", "renew", "rotate", "erase", "copy", "reclaim", "check", "stored", "record", "recorded", "cut", "clean"] as const;
if (root === undefined || !steps.some((known) => known === step)) {
  process.stderr.write(`usage: bun mirror-start-child.ts <installation> ${steps.join("|")} [account] [halt step] [selection id]\n`);
  process.exit(2);
}

const accounts = (step === "enrol" || step === "seed" || step === "stored" || step === "record" || step === "recorded" || step === "clean") && named !== undefined ? named.split(",") : ["a", "b"];
const layout = mirrorLayout(root);

const kill = () => {
  writeSync(1, `killed-after-${halt}\n`);
  if (process.platform === "win32") {
    const kernel = dlopen("kernel32.dll", { GetCurrentProcess: { args: [], returns: FFIType.i64 }, TerminateProcess: { args: [FFIType.i64, FFIType.u32], returns: FFIType.i32 } });
    kernel.symbols.TerminateProcess(kernel.symbols.GetCurrentProcess(), 9);
  }
  process.kill(process.pid, "SIGKILL");
};

const killed = Effect.sync(kill);

const oldKey: CredentialRef = { purpose: "mirror", account: "a", generation: "g1" };
const newKey: CredentialRef = { purpose: "mirror", account: "a", generation: "g2" };
const refs: ReadonlyArray<CredentialRef> = [
  ...accounts.flatMap((account) => ["g1", "g2"].map((generation) => ({ purpose: "mirror", account, generation }) as const)),
  ...["fence", "dispatch", "settings"].map((name) => ({ purpose: "journal", account: name, generation: "0" }) as const),
];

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

const enrolled = Effect.flatMap(AccountRegistry, (registry) =>
  Effect.forEach(accounts, (account) => Effect.flatMap(registry.enrol(account, "not-installed", "several"), (publication) => (publication._tag === "Done" ? Effect.void : Effect.die(publication))), { discard: true }),
).pipe(Effect.provide(layerAccountRegistry(root)), Effect.orDie);

const stored = Effect.map(
  Effect.forEach(accounts, (account) =>
    Effect.gen(function* () {
      const key = yield* tagOf({ purpose: "mirror", account, generation: "g1" });
      const store = existsSync(layout.fileOf(account, "g1"));
      return [account, { key, store, marker: key === "Found" && store ? yield* markerIn(root, account, "g1") : undefined }] as const;
    }),
  ),
  (entries) => Object.fromEntries(entries),
);

const owners: ReadonlyArray<CaptureOwner> = [...accounts.map((account) => ({ _tag: "Account", account }) as const), { _tag: "Site", site: recordedSite, profile: "desk" }];

const captureKeys = Effect.map(Effect.flatMap(openFence(root, "retained"), (fence) => fence.captures), (rows) => rows.map(({ kind, id, generation }) => ({ purpose: "capture", account: `${kind}/${id}`, generation }) as const));

const capturesIn = Effect.gen(function* () {
  return yield* makeCaptures({ directory: layout.captures, fence: yield* openFence(root, "retained"), growth: yield* volumeGrowth([root]) });
});

const recording = Effect.gen(function* () {
  const { open: opened } = yield* capturesIn;
  for (const owner of owners) yield* Effect.scoped(Effect.flatMap(opened(owner), (recording) => Effect.andThen(recording.action({ kind: "wait", target: loaded }), recording.end)));
});

const recorded = Effect.gen(function* () {
  const { list, read } = yield* capturesIn;
  const readable = (owner: CaptureOwner) => Effect.flatMap(list(owner), (held) => Effect.forEach(held, ({ id }) => Effect.map(read(owner, id), (entries) => entries?.length ?? 0)));
  const former: ReadonlyArray<CredentialRef> = halt === "none" ? [] : JSON.parse(halt);
  return {
    site: recordedSite,
    entries: Object.fromEntries(yield* Effect.forEach(owners, (owner) => Effect.map(readable(owner), (counts) => [owner._tag === "Site" ? "site" : owner.account, counts] as const))),
    folders: existsSync(path.join(layout.captures, "account")) ? readdirSync(path.join(layout.captures, "account")).filter((name) => accounts.includes(name)).toSorted() : [],
    refs: yield* captureKeys,
    former: yield* Effect.forEach(former, tagOf),
  };
});

const cleaned = Effect.flatMap(Effect.orElseSucceed(captureKeys, () => []), (captured) => Effect.forEach([...refs, ...captured], (ref) => Effect.map(Effect.flatMap(Credentials, (credentials) => credentials.remove(ref)), (removed) => removed._tag)));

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
  yield* stores.created.journal(journalFile(root));
  yield* stores.created.settings(settingsFile(root));
  for (const name of accounts) yield* joined(fence, name);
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

const createdFiles: Readonly<Record<string, string>> = { fence: layout.fence, journal: journalFile(root), settings: settingsFile(root), mirror: layout.fileOf(account, "g1") };

const halting = (): Carrier["Service"] => {
  const [store = "", point] = halt.split("-");
  const target = createdFiles[store];
  const created = new Set<unknown>();
  return {
    ...nativeCarrier,
    openExisting: (file, key) => {
      if (point === "open" && file === target) kill();
      return nativeCarrier.openExisting(file, key);
    },
    create: (file, key) => {
      const connection = nativeCarrier.create(file, key);
      if (target !== undefined && file.startsWith(target)) created.add(connection);
      return connection;
    },
    prepare: (connection, text) => {
      if (point === "commit" && text === "COMMIT" && created.has(connection)) kill();
      return nativeCarrier.prepare(connection, text);
    },
    close: (connection) => {
      nativeCarrier.close(connection);
      if (point === "close" && created.has(connection)) kill();
    },
  };
};

const keyless = Credentials.of({ ...fileCredentials(root), create: (ref, key) => Effect.andThen(halt === "journal-key" ? killed : Effect.void, fileCredentials(root).create(ref, key)) });

const haltingServices = Layer.merge(journalServicesAt(root, halting()), Layer.succeed(Credentials)(keyless));

const storesOver = (registry: AccountRegistry, journalServices: MirrorPlace["journalServices"] = haltingServices) => Effect.map(Layer.build(layerPlatform({ ...placeAt(root), journalServices }).pipe(Layer.provide(Layer.succeed(AccountRegistry)(registry)))), (context) => Context.get(context, DeviceStores));

const renewed = Effect.flatMap(storesOver(unreadRegistry), ({ renew }) => renew("journal"));

const connected = Effect.gen(function* () {
  const deviceStores = yield* storesOver({ ...unreadRegistry, known: Effect.succeed([]) });
  yield* deviceStores.create(account, "g1");
  yield* deviceStores.admit(account, "g1");
});

const cut = Effect.gen(function* () {
  const services = yield* Effect.context<Carrier | Credentials | Reactivity.Reactivity>();
  const credentials = Context.get(services, Credentials);
  const cutting = Credentials.of({ ...credentials, remove: (ref) => Effect.andThen(ref.purpose === halt ? killed : Effect.void, credentials.remove(ref)) });
  const registry = Context.get(yield* Layer.build(layerAccountRegistry(root)), AccountRegistry);
  const deviceStores = yield* storesOver(registry, Layer.succeedContext(Context.add(services, Credentials, cutting)));
  yield* deviceStores.erase(account, DataClass.literals);
});

const interrupted = Effect.gen(function* () {
  const fence = yield* openFence(root, "retained");
  const rows = yield* fence.lifetimes;
  const handles = yield* makeHandles({ fence, accounts: rows.map((row) => [row.account, row.generation] as const), acquire: mirrorAcquire(layout.fileOf) });
  const removeCredential = removedWith(yield* Credentials);
  if (step === "rotate") {
    const growth = yield* volumeGrowth([root]);
    const rotator = makeRotator({ handles, fence, migrations: mirrorMigrations, directoryOf: layout.directoryOf, fileOf: layout.fileOf, growth, removeCredential: (ref) => Effect.orDie(removeCredential(ref)), at: (at: RotationStep) => (at === halt ? killed : Effect.void) });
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
    yield* eraser.erase(account, ownedParts);
  }
});

const told = <A, E, R>(report: Effect.Effect<A, E, R>) => Effect.map(report, (value) => void writeSync(1, `${JSON.stringify(value)}\n`));

const work = step === "check" ? told(checked) : step === "stored" ? told(stored) : step === "record" ? Effect.orDie(recording) : step === "recorded" ? told(Effect.orDie(recorded)) : step === "cut" ? Effect.orDie(cut) : step === "clean" ? told(cleaned) : step === "seed" ? seed : step === "enrol" ? enrolled : step === "connect" ? Effect.orDie(connected) : step === "renew" ? Effect.orDie(renewed) : step === "copy" ? held : interrupted;

await Effect.runPromise(work.pipe(Effect.scoped, Effect.provide(process.env["OWNMCP_START_CREDENTIALS"] === "system" ? systemServices : servicesAt(root))));
