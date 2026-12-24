import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, readdirSync, rmSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { actions } from "@ownmcp/actions/registry";
import { Carrier, CarrierUnavailable } from "@ownmcp/mirror/carrier";
import { missing } from "@ownmcp/mirror/credential";
import { type ClassEraser, ClassErasers } from "@ownmcp/mirror/erase";
import { selected } from "@ownmcp/mirror/rotation";
import { storageReport } from "@ownmcp/mirror/storage-doctor";
import { StoreRefused } from "@ownmcp/mirror/store";
import { Unicode, UnicodeUnavailable } from "@ownmcp/mirror/unicode";
import { Effect, Exit, Fiber, Layer, Logger } from "effect";
import { layerNoPlatform, mirrorIn } from "../test/admission-seams.ts";
import { countedCarrier, fileCredentials, hasKey, journalServicesAt, keyFile, markerBody, markerId, migrationCopy, placeAt, servicesAt, storedMarker } from "../test/mirror-start.ts";
import { own } from "../test/own-installation.ts";
import { registryOf } from "../test/platform-engine.ts";
import { layerActions } from "./actions.ts";
import { daemonWith, layerMirror, type MirrorPlace, type MirrorState, openFence } from "./daemon.ts";
import { mirrorLayout } from "./mirror-layout.ts";
import { type Endpoint, pipeOf, socketIn } from "./endpoint.ts";
import { callerOver } from "./rpc.ts";
import { SessionTransport } from "./session.ts";
import { ShellControl, SupervisorChannel, supervisorChannelOver } from "./supervised.ts";
import { makeToolbox } from "./tools.ts";
import { connect, Transport } from "./transport.ts";
import { version } from "./version.ts";
import { currentUserSid } from "./windows/pipe.ts";

const child = path.join(import.meta.dir, "..", "test", "mirror-start-child.ts");

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()));
});

const within = <A>(promise: Promise<A>, ms = 10_000): Promise<A> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`No result within ${ms} ms.`)), ms);
  });
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
};

const installation = async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "ownmcp-mirror-start-"));
  cleanups.push(() => rm(directory, { recursive: true, force: true }));
  return directory;
};

const testEndpoint = async (): Promise<Endpoint> => {
  if (process.platform === "win32") return pipeOf(`ownmcp-test-${crypto.randomUUID()}`, currentUserSid());
  const directory = await mkdtemp("/tmp/ownmcp-test-");
  cleanups.push(() => rm(directory, { recursive: true, force: true }));
  return socketIn(directory);
};

const prepared = async (root: string, ...args: ReadonlyArray<string>) => {
  const spawned = Bun.spawn([process.execPath, child, root, ...args], { stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([new Response(spawned.stdout).text(), new Response(spawned.stderr).text(), spawned.exited]);
  return { code, stdout, stderr };
};

const interrupted = async (root: string, step: "rotate" | "erase" | "copy" | "reclaim", account: string, halt: string) => {
  const killed = await prepared(root, step, account, halt);
  expect(killed.stdout).toContain(`killed-after-${halt}`);
};

const answers = async (target: Endpoint) => {
  const duplex = await Effect.runPromise(connect(target));
  if (duplex === "absent") return false;
  duplex.destroy();
  return true;
};

const reads = (mirror: MirrorState, account: string) =>
  mirror._tag === "Started" ? Effect.runPromise(Effect.exit(mirror.handles.borrow(account, ({ mirror: store }) => store.get("message", markerId(account))))).then((exit) => (Exit.isSuccess(exit) ? exit.value?.body : exit.cause.toString())) : Promise.resolve(mirror._tag);

const statusCall = (target: Endpoint) =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const duplex = yield* connect(target);
        if (duplex === "absent") return yield* Effect.die(new Error("The daemon does not listen."));
        const call = yield* callerOver(duplex, actions);
        return yield* call("status show", {});
      }),
    ),
  );

const running = async (place: MirrorPlace, classes: ReadonlyArray<ClassEraser> = [], registry: Layer.Layer<never> = Layer.empty) => {
  const target = await testEndpoint();
  const stdin = new TransformStream<Uint8Array, Uint8Array>();
  const mirror = Promise.withResolvers<MirrorState>();
  const logs: string[] = [];
  const logger = Logger.layer([Logger.make(({ message }) => void logs.push(String(message)))]);
  const stores = Layer.tap(layerMirror(place).pipe(Layer.provide(registry)), (context) => Effect.sync(() => mirror.resolve(mirrorIn(context))));
  const engine = Effect.scoped(
    Effect.gen(function* () {
      const { channel, shell } = yield* supervisorChannelOver({ input: () => stdin.readable, output: async () => undefined });
      yield* daemonWith(makeToolbox({ tools: [] }), own, target, Effect.void, layerActions.pipe(Layer.provideMerge(layerNoPlatform), Layer.provideMerge(stores))).pipe(
        Effect.provideService(SupervisorChannel, channel),
        Effect.provideService(ShellControl, shell),
        Effect.provideService(ClassErasers, classes),
      );
    }),
  );
  const fiber = Effect.runFork(engine.pipe(Effect.provide(Layer.mergeAll(Transport.layer, SessionTransport.native(1_000), logger))));
  const stopped = Effect.runPromise(Fiber.await(fiber));
  cleanups.push(() => Effect.runPromise(Fiber.interrupt(fiber)).then(() => undefined));
  const listening = async () => {
    for (const deadline = Date.now() + 10_000; Date.now() < deadline; await Bun.sleep(20)) if (logs.some((line) => line.startsWith("listening on ")) && (await answers(target))) return true;
    return false;
  };
  const stop = async () => {
    await stdin.writable.close();
    return stopped;
  };
  return { target, mirror: mirror.promise, logs, listening, stop };
};

const rotationRows = (root: string) => Effect.runPromise(Effect.scoped(Effect.flatMap(openFence(root, "retained"), (fence) => fence.rotations)).pipe(Effect.provide(servicesAt(root))));

const pendingRows = (root: string) => Effect.runPromise(Effect.scoped(Effect.flatMap(openFence(root, "retained"), (fence) => fence.pending)).pipe(Effect.provide(servicesAt(root))));

const sealable = process.platform !== "win32" && process.getuid?.() !== 0;

const held = process.platform === "darwin";

const sealed = (directory: string) => {
  chmodSync(directory, 0o000);
  cleanups.unshift(async () => chmodSync(directory, 0o700));
  return () => chmodSync(directory, 0o700);
};

const stores = (root: string, account: string) => ({ g1: existsSync(mirrorLayout(root).fileOf(account, "g1")), g2: existsSync(mirrorLayout(root).fileOf(account, "g2")) });

const keys = (root: string, account: string) => ({ g1: hasKey(root, account, "g1"), g2: hasKey(root, account, "g2") });

describe("a daemon that starts over mirror stores", () => {
  test.skipIf(held)("settles a rotation killed after the selector rename before it admits a call, removes the old key from the credential service, opens the pair the selector names and closes every store at the stop", async () => {
    const root = await installation();
    expect((await prepared(root, "seed")).code).toBe(0);
    await interrupted(root, "rotate", "a", "renamed");
    const reached = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    const counted = countedCarrier();
    const daemonRun = await running(placeAt(root, { carrier: counted.carrier, hold: Effect.andThen(Effect.sync(reached.resolve), Effect.promise(() => gate.promise)) }));
    await within(reached.promise);
    const reply = statusCall(daemonRun.target);
    const duringRecovery = await Promise.race([reply.then(() => "replied"), Bun.sleep(300).then(() => "held")]);
    gate.resolve();
    expect(duringRecovery).toBe("held");
    expect(await within(reply)).toMatchObject({ version });
    expect(await daemonRun.listening()).toBe(true);
    const mirror = await daemonRun.mirror;
    expect({ tag: mirror._tag, refused: mirror._tag === "Started" ? mirror.refused : null, a: mirror._tag === "Started" ? mirror.handles.status("a") : null }).toEqual({ tag: "Started", refused: [], a: "ready" });
    expect({ a: await reads(mirror, "a"), b: await reads(mirror, "b") }).toEqual({ a: markerBody("a"), b: markerBody("b") });
    expect(Exit.isSuccess(await daemonRun.stop())).toBe(true);
    expect(counted.live()).toBe(0);
    expect((await Effect.runPromise(selected(mirrorLayout(root).directoryOf("a"))))?.generation).toBe("g2");
    expect(await Effect.runPromise(storedMarker(root, "a", "g2"))).toBe(markerBody("a"));
    expect({ stores: stores(root, "a"), keys: keys(root, "a"), rotations: await rotationRows(root) }).toEqual({ stores: { g1: false, g2: true }, keys: { g1: false, g2: true }, rotations: [] });
    expect(await Effect.runPromise(fileCredentials(root).lookup({ purpose: "mirror", account: "a", generation: "g1" }))).toEqual(missing);
  });

  test.skipIf(held)("settles a rotation killed before the selector rename on the source pair and removes the new pair", async () => {
    const root = await installation();
    expect((await prepared(root, "seed")).code).toBe(0);
    await interrupted(root, "rotate", "a", "verified");
    const daemonRun = await running(placeAt(root));
    expect(await daemonRun.listening()).toBe(true);
    expect(await reads(await daemonRun.mirror, "a")).toBe(markerBody("a"));
    await daemonRun.stop();
    expect(await Effect.runPromise(selected(mirrorLayout(root).directoryOf("a")))).toBeUndefined();
    expect(await Effect.runPromise(storedMarker(root, "a", "g1"))).toBe(markerBody("a"));
    expect({ stores: stores(root, "a"), keys: keys(root, "a"), rotations: await rotationRows(root) }).toEqual({ stores: { g1: true, g2: false }, keys: { g1: true, g2: false }, rotations: [] });
  });

  test.skipIf(held || process.platform === "win32")("keeps an account whose recovery fails refused while the other account settles and the daemon answers", async () => {
    const root = await installation();
    expect((await prepared(root, "seed")).code).toBe(0);
    await interrupted(root, "rotate", "a", "renamed");
    await interrupted(root, "rotate", "b", "renamed");
    const sealed = mirrorLayout(root).directoryOf("a");
    chmodSync(sealed, 0o300);
    cleanups.unshift(async () => chmodSync(sealed, 0o700));
    const daemonRun = await running(placeAt(root));
    expect(await daemonRun.listening()).toBe(true);
    const mirror = await daemonRun.mirror;
    expect(mirror._tag === "Started" ? mirror.refused : mirror._tag).toEqual(["a"]);
    const a = await reads(mirror, "a");
    expect({ a: a?.includes("StoreRetired"), b: await reads(mirror, "b") }).toEqual({ a: true, b: markerBody("b") });
    await daemonRun.stop();
    chmodSync(sealed, 0o700);
    expect({ a: stores(root, "a"), b: stores(root, "b"), rotations: (await rotationRows(root)).map((row) => row.account) }).toEqual({ a: { g1: true, g2: true }, b: { g1: false, g2: true }, rotations: ["a"] });
  });

  test.skipIf(held)("completes an erase killed after its intent before it admits a call, and the other account keeps its store", async () => {
    const root = await installation();
    expect((await prepared(root, "seed")).code).toBe(0);
    await interrupted(root, "erase", "a", "intent");
    const daemonRun = await running(placeAt(root));
    expect(await daemonRun.listening()).toBe(true);
    const mirror = await daemonRun.mirror;
    expect(await reads(mirror, "b")).toBe(markerBody("b"));
    await daemonRun.stop();
    expect({ stores: stores(root, "a"), keys: keys(root, "a"), b: await Effect.runPromise(storedMarker(root, "b", "g1")) }).toEqual({ stores: { g1: false, g2: false }, keys: { g1: false, g2: false }, b: markerBody("b") });
  });

  test.skipIf(held || !sealable)("keeps the key, the intent and the refusal of an erase whose generation directory is unreadable, opens the other account and erases on the next start", async () => {
    const root = await installation();
    expect((await prepared(root, "seed")).code).toBe(0);
    await interrupted(root, "erase", "a", "intent");
    const unsealed = sealed(path.dirname(mirrorLayout(root).fileOf("a", "g1")));
    const sealedRun = await running(placeAt(root));
    expect(await sealedRun.listening()).toBe(true);
    const mirror = await sealedRun.mirror;
    const a = await reads(mirror, "a");
    expect({ refused: mirror._tag === "Started" ? mirror.refused : mirror._tag, a: a?.includes("StoreRetired"), b: await reads(mirror, "b") }).toEqual({ refused: ["a"], a: true, b: markerBody("b") });
    await sealedRun.stop();
    unsealed();
    expect({ stores: stores(root, "a"), keys: keys(root, "a"), pending: (await pendingRows(root)).map((row) => row.account) }).toEqual({ stores: { g1: true, g2: false }, keys: { g1: true, g2: false }, pending: ["a"] });
    const retry = await running(placeAt(root));
    expect(await retry.listening()).toBe(true);
    await retry.stop();
    expect({ stores: stores(root, "a"), keys: keys(root, "a"), pending: await pendingRows(root) }).toEqual({ stores: { g1: false, g2: false }, keys: { g1: false, g2: false }, pending: [] });
  });

  test.skipIf(held)("keeps an account closed while no eraser is there for its stored class, opens the other one, and finishes the erase on the first start with that eraser", async () => {
    const root = await installation();
    expect((await prepared(root, "seed")).code).toBe(0);
    await Effect.runPromise(Effect.scoped(Effect.flatMap(openFence(root, "retained"), (fence) => fence.intended("a", "g1", ["capture"]))).pipe(Effect.provide(servicesAt(root))));
    const erased: string[] = [];
    const started = async (classes: ReadonlyArray<ClassEraser>) => {
      const daemonRun = await running(placeAt(root), classes);
      expect(await daemonRun.listening()).toBe(true);
      const mirror = await daemonRun.mirror;
      const seen = { refused: mirror._tag === "Started" ? mirror.refused : mirror._tag, a: (await reads(mirror, "a"))?.includes("StoreRetired"), b: await reads(mirror, "b") };
      await daemonRun.stop();
      return { ...seen, erased: [...erased], pending: (await pendingRows(root)).map(({ account, selection }) => [account, selection]) };
    };
    expect([await started([]), await started([{ name: "capture", present: () => Effect.succeed(false), erase: ({ account }) => Effect.sync(() => erased.push(account)) }])]).toEqual([
      { refused: ["a"], a: true, b: markerBody("b"), erased: [], pending: [["a", ["capture"]]] },
      { refused: [], a: true, b: markerBody("b"), erased: ["a"], pending: [] },
    ]);
    expect(stores(root, "a").g1).toBe(true);
  });

  test.skipIf(held)("completes a reclaim killed after its first unlink before it admits a call, so the ledger is empty and no migration copy is left", async () => {
    const root = await installation();
    expect((await prepared(root, "seed")).code).toBe(0);
    await interrupted(root, "copy", "a", "copy");
    const copies = [migrationCopy(root, "a"), `${migrationCopy(root, "a")}-wal`, `${migrationCopy(root, "a")}-shm`];
    expect(copies.map((file) => existsSync(file))).toEqual([true, true, true]);
    await interrupted(root, "reclaim", "a", "unlink");
    const ledger = mirrorLayout(root).ledger;
    expect({ intents: readdirSync(ledger).length, left: copies.filter((file) => existsSync(file)).length }).toEqual({ intents: 1, left: 2 });
    const daemonRun = await running(placeAt(root));
    expect(await daemonRun.listening()).toBe(true);
    expect(await reads(await daemonRun.mirror, "a")).toBe(markerBody("a"));
    await daemonRun.stop();
    const report = await Effect.runPromise(storageReport(root));
    expect({
      intents: readdirSync(ledger),
      left: copies.filter((file) => existsSync(file)),
      copies: report.items.filter((item) => item.category === "migrationCopy").length,
      databases: report.items.filter((item) => item.category === "database").map((item) => item.file).toSorted(),
    }).toEqual({ intents: [], left: [], copies: 0, databases: [path.join("mirror", "a", "g1", "mirror.db"), path.join("mirror", "b", "g1", "mirror.db")] });
    expect(await Effect.runPromise(storedMarker(root, "a", "g1"))).toBe(markerBody("a"));
  });

  test.skipIf(held || !sealable)("answers over a reclaim ledger directory that cannot be searched, keeps the intent and the copies, and completes the reclaim on the next start", async () => {
    const root = await installation();
    expect((await prepared(root, "seed")).code).toBe(0);
    await interrupted(root, "copy", "a", "copy");
    await interrupted(root, "reclaim", "a", "unlink");
    const copies = [migrationCopy(root, "a"), `${migrationCopy(root, "a")}-wal`, `${migrationCopy(root, "a")}-shm`];
    const ledger = mirrorLayout(root).ledger;
    const unsealed = sealed(path.dirname(ledger));
    const sealedRun = await running(placeAt(root));
    expect(await sealedRun.listening()).toBe(true);
    expect(await reads(await sealedRun.mirror, "a")).toBe(markerBody("a"));
    await sealedRun.stop();
    unsealed();
    expect({ intents: readdirSync(ledger).length, left: copies.filter((file) => existsSync(file)).length }).toEqual({ intents: 1, left: 2 });
    const retry = await running(placeAt(root));
    expect(await retry.listening()).toBe(true);
    await retry.stop();
    expect({ intents: readdirSync(ledger), left: copies.filter((file) => existsSync(file)) }).toEqual({ intents: [], left: [] });
  });

  test.skipIf(!held)("answers on darwin and refuses every account with BLOCKED-MAC-CARRIER", async () => {
    const root = await installation();
    expect((await prepared(root, "seed")).code).toBe(0);
    const daemonRun = await running(placeAt(root));
    expect(await daemonRun.listening()).toBe(true);
    const mirror = await daemonRun.mirror;
    expect({ a: (await reads(mirror, "a"))?.includes("BLOCKED-MAC-CARRIER"), b: (await reads(mirror, "b"))?.includes("BLOCKED-MAC-CARRIER") }).toEqual({ a: true, b: true });
    expect(Exit.isSuccess(await daemonRun.stop())).toBe(true);
  });

  test("answers without loading the carrier when the installation holds no fence store", async () => {
    const root = await installation();
    const daemonRun = await running({ ...placeAt(root), journalServices: Layer.effect(Carrier)(Effect.die(new Error("the carrier loaded"))).pipe(Layer.merge(journalServicesAt(root))) }, [], registryOf([]));
    expect(await daemonRun.listening()).toBe(true);
    expect((await daemonRun.mirror)._tag).toBe("Absent");
    expect(Exit.isSuccess(await daemonRun.stop())).toBe(true);
  });

  test("answers with the mirror unavailable when the fence key is missing", async () => {
    const root = await installation();
    expect((await prepared(root, "seed")).code).toBe(0);
    rmSync(keyFile(root, { purpose: "journal", account: "fence", generation: "0" }));
    const daemonRun = await running(placeAt(root));
    expect(await daemonRun.listening()).toBe(true);
    expect((await daemonRun.mirror)._tag).toBe("Unavailable");
    expect(Exit.isSuccess(await daemonRun.stop())).toBe(true);
  });

  test.skipIf(!sealable)("answers with the mirror unavailable when the fence directory is unreadable", async () => {
    const root = await installation();
    expect((await prepared(root, "seed")).code).toBe(0);
    const unsealed = sealed(path.dirname(mirrorLayout(root).fence));
    const daemonRun = await running(placeAt(root));
    expect(await daemonRun.listening()).toBe(true);
    expect((await daemonRun.mirror)._tag).toBe("Unavailable");
    expect(Exit.isSuccess(await daemonRun.stop())).toBe(true);
    unsealed();
  });

  const home = "/home/someone/.local/lib/ownmcp";
  const loaderText = "the loader reported a digest the selected build does not have";
  test.each([
    ["an unqualified ICU library", Layer.effect(Unicode)(Effect.fail(new UnicodeUnavailable({ reason: "Unqualified", path: `${home}/libownmcp-icu.so`, detail: loaderText }))), "UnicodeUnavailable (unicode_unavailable): Unqualified"],
    ["an absent carrier", Layer.effect(Carrier)(Effect.fail(new CarrierUnavailable({ reason: "Absent", path: `${home}/ownmcp-sqlcipher.node`, detail: loaderText }))), "CarrierUnavailable (carrier_unavailable): Absent"],
    ["a store from a newer schema", Layer.effect(Carrier)(Effect.fail(new StoreRefused({ reason: "FutureSchema", detail: `${home}/mirror.db: ${loaderText}` }))), "StoreRefused (store_refused): FutureSchema"],
  ])("logs the tag, catalog code and reason of %s before it answers, and keeps its path and detail out of the log", async (_, failing, expected) => {
    const root = await installation();
    expect((await prepared(root, "seed")).code).toBe(0);
    const daemonRun = await running({ ...placeAt(root), journalServices: Layer.mergeAll(journalServicesAt(root), failing) });
    expect(await daemonRun.listening()).toBe(true);
    expect(Exit.isSuccess(await daemonRun.stop())).toBe(true);
    expect({
      line: daemonRun.logs.find((line) => line.startsWith("mirror")),
      leaked: daemonRun.logs.filter((line) => line.includes(home) || line.includes("loader")),
    }).toEqual({ line: `mirror unavailable: ${expected}`, leaked: [] });
  });
});
