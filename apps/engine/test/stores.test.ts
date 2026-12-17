import { afterEach, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Grant } from "@ownmcp/contracts/grant";
import { type Authority, checkGrant, isWrite, principalOf, profileOf, scopeOf } from "@ownmcp/core/grant";
import type { Journal } from "@ownmcp/core/journal";
import { Credentials, layerHeld, storeStateOf } from "@ownmcp/mirror/credential";
import { StoreLocked } from "@ownmcp/mirror/gate";
import { search } from "@ownmcp/mirror/search";
import { StoreRefused } from "@ownmcp/mirror/store";
import { Unicode, UnicodeUnavailable } from "@ownmcp/mirror/unicode";
import { Cause, Context, Duration, Effect, Exit, Layer, Option, Result, Schema } from "effect";
import { budgetOf, writeOf } from "../../../packages/core/test/journal-store.ts";
import { actionTools, platformToolOf } from "../src/actions.ts";
import { Accounts, PlatformDispatch, PlatformTools, WriteJournal } from "../src/admission.ts";
import { Mirror, type MirrorState, mirrorLayout, openFence } from "../src/daemon.ts";
import { EngineFenced } from "../src/errors.ts";
import { DeviceJournal, journalFile } from "../src/platform.ts";
import { actingAs, layerProfiles, Principal, Profiles } from "../src/profiles.ts";
import { keyFile, markerBody, markerId, nativeCarrier, servicesAt, unicode } from "./mirror-start.ts";
import { cacheRow, callAction, type Connection, platformAt, runDaemon, seedAccounts, storeRows, testEndpoint, withJournal } from "./platform-engine.ts";

const directories: Array<string> = [];

afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

const installation = () => {
  const directory = mkdtempSync(path.join(process.platform === "win32" ? tmpdir() : "/tmp", "ownmcp-stores-"));
  directories.push(directory);
  return directory;
};

const journalRef = { purpose: "journal", account: "dispatch", generation: "0" } as const;

const grant: Grant = { principal: { entry: "stdio", profile: "default" }, selection: { kind: "allAccounts", defaultLevel: "readWrite" }, tools: { kind: "all" }, entries: [] };

const scope = scopeOf(Result.getOrThrow(principalOf(grant.principal)));

const sendAuthority = (): Authority<"write"> => {
  const authority = checkGrant(grant, [{ kind: "account", account: "a", integration: "site" }], [{ name: "send", effect: "write", integration: "site" }], { tool: "send", account: "a" });
  if (Result.isFailure(authority) || !isWrite(authority.success)) throw new Error("The fixture grant admits no write.");
  return authority.success;
};

const claimed = (journal: Journal, intent: string) => Effect.map(journal.admit(budgetOf({ classLimit: 200, routeLimit: 200, dayLimit: 200 }), writeOf({ account: "a", scope, intent, tool: "send", invalidates: ["message:old"] })), ({ claim }) => claim.id);

const seedClaim = (root: string, settled: boolean) =>
  withJournal(root, "fresh", (journal) =>
    Effect.gen(function* () {
      const id = yield* claimed(journal, "i-1");
      yield* journal.handoff(id, Effect.void);
      if (settled) yield* journal.settle(id, { outcome: "committed" }, "succeeded");
      return id;
    }),
  );

const hash = (file: string) => {
  try {
    return Bun.hash(readFileSync(file)).toString();
  } catch {
    return "absent";
  }
};

const replaced = (file: string) => {
  copyFileSync(file, `${file}.copy`);
  renameSync(`${file}.copy`, file);
};

const neighbouringNtfsIds = (file: string) => {
  const ids = new Map<string, bigint>();
  const lstat = fs.lstatSync;
  return spyOn(fs, "lstatSync").mockImplementation(((target: string, options?: { bigint?: boolean }) => {
    const stats = lstat(target, options);
    if (stats === undefined || target !== file) return stats;
    const id = ids.get(String(stats.ino)) ?? 0x23000000008564n + BigInt(ids.size);
    ids.set(String(stats.ino), id);
    return Object.assign(stats, { ino: options?.bigint === true ? id : Number(id) });
  }) as typeof fs.lstatSync);
};

type Fixture = ReturnType<typeof platformAt>;

type Platform = Context.Context<Mirror | DeviceJournal | WriteJournal>;

const built = <A, E>(fixture: Fixture, use: (context: Platform) => Effect.Effect<A, E, Unicode>) =>
  Effect.runPromise(Effect.scoped(Effect.flatMap(Layer.build(fixture.platform), use)).pipe(Effect.provideService(Unicode, unicode)));

const pragma = (connection: Connection, statement: string) => {
  const prepared = nativeCarrier.prepare(connection, statement);
  try {
    return nativeCarrier.values(prepared)[0]?.[0];
  } finally {
    nativeCarrier.finalize(prepared);
  }
};

const dropHistory = (root: string) => {
  const connection = nativeCarrier.openExisting(journalFile(root), new Uint8Array(readFileSync(keyFile(root, journalRef))));
  try {
    pragma(connection, "DROP TABLE history");
  } finally {
    nativeCarrier.close(connection);
  }
};

const tagOf = (error: unknown) => (typeof error === "object" && error !== null && "_tag" in error ? error._tag : undefined);

const codeOf = (error: unknown) => (typeof error === "object" && error !== null && "code" in error ? error.code : undefined);

const errorOf = (exit: Exit.Exit<unknown, unknown>) => (Exit.isFailure(exit) ? Cause.squash(exit.cause) : undefined);

const refusalOf = (exit: Exit.Exit<unknown, unknown>) => {
  const error = errorOf(exit);
  if (error instanceof StoreRefused) return `StoreRefused ${error.reason}`;
  if (error instanceof StoreLocked) return "StoreLocked";
  return error === undefined ? "opened" : String(error);
};

const started = (mirror: MirrorState) => {
  if (mirror._tag !== "Started") throw new Error(`The mirror is ${mirror._tag}.`);
  return mirror;
};

const statusOf = (context: Context.Context<DeviceJournal>) => Context.get(context, DeviceJournal).status;

const usedOf = (context: Context.Context<DeviceJournal>) =>
  Effect.gen(function* () {
    let work = 0;
    const exit = yield* Effect.exit(Context.get(context, DeviceJournal).use(() => Effect.sync(() => void work++)));
    return { failure: Exit.isFailure(exit) ? Cause.squash(exit.cause) : undefined, work };
  });

const locked = { failure: { _tag: "StoreLocked" }, work: 0 };

const withFence = (root: string) =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        mkdirSync(path.dirname(mirrorLayout(root).fence), { recursive: true });
        const fence = yield* openFence(root, "fresh");
        yield* fence.registered("a", "g1");
      }),
    ).pipe(Effect.provide(servicesAt(root))),
  );

const held = Effect.runSync(Effect.scoped(Effect.map(Layer.build(layerHeld), (context) => Context.get(context, Credentials))));

describe("the engine opens its stores behind the fence", () => {
  test("S1: a second daemon on one data directory fails at the fence and opens nothing", async () => {
    const root = installation();
    await seedAccounts(root);
    await seedClaim(root, false);
    const winner = platformAt(root);
    const loser = platformAt(root);
    const first = runDaemon(winner.place, testEndpoint(installation()));
    await first.announced;
    const second = runDaemon(loser.place, testEndpoint(installation()), Duration.zero);
    const exit = await second.exit;
    await first.stop();
    expect({
      fenced: errorOf(exit) instanceof EngineFenced,
      opens: loser.opens(),
      lookups: loser.keyLookups(),
      recoveries: second.logs.filter((line) => line.startsWith("journal") || line.startsWith("mirror")),
    }).toEqual({ fenced: true, opens: 0, lookups: 0, recoveries: [] });
    expect(winner.opens()).toBeGreaterThan(0);
  });

  test("S2: a call waits until the journal key is read and the journal recovered", async () => {
    const root = installation();
    await seedAccounts(root);
    const id = await seedClaim(root, false);
    const gate = Promise.withResolvers<void>();
    const reached = Promise.withResolvers<void>();
    const fixture = platformAt(root, { journalLookup: Effect.andThen(Effect.sync(reached.resolve), Effect.promise(() => gate.promise)) });
    const target = testEndpoint(installation());
    const daemonRun = runDaemon(fixture.place, target);
    try {
      const first = await Promise.race([reached.promise.then(() => "gate"), daemonRun.announced.then(() => "announced")]);
      const reply = callAction(target, "status show");
      const whileClosed = await Promise.race([reply.then(() => "reply"), Bun.sleep(300).then(() => "held")]);
      gate.resolve();
      await reply;
      const state = await withJournal(root, "retained", (journal) => Effect.map(journal.attemptInScope(scope, id), Option.map(({ attempt }) => attempt.state)));
      expect({ first, whileClosed, state }).toEqual({ first: "gate", whileClosed: "held", state: Option.some("maybe_committed") });
    } finally {
      gate.resolve();
      await daemonRun.stop();
    }
  });

  test("S3: a start without a fence store leaves engine.fence alone and an empty storage inventory", async () => {
    const root = installation();
    const fixture = platformAt(root);
    const target = testEndpoint(installation());
    const daemonRun = runDaemon(fixture.place, target);
    await daemonRun.announced;
    const storage = await callAction(target, "storage show");
    const listed = readdirSync(root);
    await daemonRun.stop();
    expect({ listed, storage, keyCreations: fixture.keyCreations() }).toEqual({ listed: ["engine.fence"], storage: { destinations: [], selections: [] }, keyCreations: 0 });
  });

  test("S4a: an absent journal is created for an account and reopened", async () => {
    const root = installation();
    await withFence(root);
    const fixture = platformAt(root);
    const status = await built(fixture, statusOf);
    expect({ status, keyCreations: fixture.keyCreations(), opens: fixture.opens(journalFile(root)) }).toEqual({ status: { readiness: "ready" }, keyCreations: 1, opens: 2 });
  });

  test("S4b: a retained journal without its key is key_missing and stays unopened", async () => {
    const root = installation();
    await seedClaim(root, true);
    const before = hash(journalFile(root));
    rmSync(keyFile(root, journalRef));
    const fixture = platformAt(root);
    const status = await built(fixture, statusOf);
    expect({ readiness: status.readiness, cause: refusalOf(Exit.fail(status.cause)), opens: fixture.opens(journalFile(root)), keyCreations: fixture.keyCreations(), hash: hash(journalFile(root)) }).toEqual({
      readiness: "key_missing",
      cause: "StoreRefused KeyMissing",
      opens: 0,
      keyCreations: 0,
      hash: before,
    });
  });

  test("S4c: a retained journal behind an unavailable credential service is locked", async () => {
    const root = installation();
    await seedClaim(root, true);
    const fixture = platformAt(root, { unavailable: (ref) => ref.account === "dispatch" });
    const status = await built(fixture, statusOf);
    expect({ readiness: status.readiness, cause: refusalOf(Exit.fail(status.cause)), opens: fixture.opens(journalFile(root)), keyCreations: fixture.keyCreations() }).toEqual({ readiness: "locked", cause: "StoreLocked", opens: 0, keyCreations: 0 });
  });

  for (const [name, refusal] of [
    ["an unavailable service", "StoreLocked"],
    ["a missing key", "StoreRefused KeyMissing"],
    ["a replaced key", "StoreRefused KeyRejected"],
  ] as const) {
    test(`S5: ${name} for A refuses A's store unchanged and B's store answers`, async () => {
      const root = installation();
      await seedAccounts(root);
      await seedClaim(root, true);
      const file = mirrorLayout(root).fileOf("a", "g1");
      const before = [hash(file), hash(`${file}-wal`)];
      const ref = { purpose: "mirror", account: "a", generation: "g1" } as const;
      if (refusal === "StoreRefused KeyMissing") rmSync(keyFile(root, ref));
      if (refusal === "StoreRefused KeyRejected") writeFileSync(keyFile(root, ref), new Uint8Array(32).fill(8));
      const fixture = platformAt(root, { unavailable: (asked) => refusal === "StoreLocked" && asked.purpose === "mirror" && asked.account === "a" });
      const seen = await built(fixture, (context) =>
        Effect.gen(function* () {
          const { handles } = started(Context.get(context, Mirror));
          const a = refusalOf(yield* Effect.exit(handles.borrow("a", ({ mirror }) => mirror.get("message", markerId("a")))));
          const counts = { opens: fixture.opens(file), keyCreations: fixture.keyCreations() };
          const b = yield* handles.borrow("b", ({ mirror }) => mirror.get("message", markerId("b")));
          return { a, counts, b: b?.body };
        }),
      );
      expect({ a: seen.a, b: seen.b, hashes: [hash(file), hash(`${file}-wal`)] }).toEqual({ a: refusal, b: markerBody("b"), hashes: before });
      if (refusal === "StoreRefused KeyMissing") expect(seen.counts).toEqual({ opens: 0, keyCreations: 0 });
    });
  }

  test("S6a: a key_missing journal leaves log rows readable", async () => {
    const root = installation();
    await seedAccounts(root);
    await seedClaim(root, true);
    rmSync(keyFile(root, journalRef));
    const seen = await built(platformAt(root), (context) =>
      Effect.gen(function* () {
        const { handles } = started(Context.get(context, Mirror));
        const row = yield* handles.borrow("a", ({ mirror }) => mirror.get("message", markerId("a")));
        const page = yield* handles.borrow("a", ({ mirror }) => search({ query: "zebra", accounts: [{ account: "a", scopes: ["granted"], mirror }] }));
        return { status: (yield* statusOf(context)).readiness, used: yield* usedOf(context), row: row?.body, hits: page.hits.map((hit) => hit.id) };
      }),
    );
    expect(seen).toEqual({ status: "key_missing", used: locked, row: markerBody("a"), hits: [markerId("a")] });
  });

  test.skipIf(process.platform === "win32")("S6b: a ready journal replaced on disk turns unknown and runs no work", async () => {
    const root = installation();
    await seedClaim(root, true);
    const seen = await built(platformAt(root), (context) =>
      Effect.gen(function* () {
        const before = (yield* statusOf(context)).readiness;
        replaced(journalFile(root));
        return { before, after: (yield* statusOf(context)).readiness, used: yield* usedOf(context) };
      }),
    );
    expect(seen).toEqual({ before: "ready", after: "unknown", used: locked });
  });

  test.skipIf(process.platform === "win32")("S6c: a journal replaced during its open is unknown and runs no work", async () => {
    const root = installation();
    await seedClaim(root, true);
    const fixture = platformAt(root, { afterOpen: (file) => file === journalFile(root) && replaced(file) });
    const seen = await built(fixture, (context) => Effect.gen(function* () {
      return { status: (yield* statusOf(context)).readiness, used: yield* usedOf(context) };
    }));
    expect(seen).toEqual({ status: "unknown", used: locked });
  });

  test("S6d: a key_missing journal replaced on disk turns unknown", async () => {
    const root = installation();
    await seedClaim(root, true);
    rmSync(keyFile(root, journalRef));
    const fixture = platformAt(root);
    const seen = await built(fixture, (context) =>
      Effect.gen(function* () {
        const before = (yield* statusOf(context)).readiness;
        replaced(journalFile(root));
        return { before, opens: fixture.opens(journalFile(root)), after: (yield* statusOf(context)).readiness, used: yield* usedOf(context) };
      }),
    );
    expect(seen).toEqual({ before: "key_missing", opens: 0, after: "unknown", used: locked });
  });

  test("S6e: a key_missing journal replaced by its neighbouring NTFS file id turns unknown", async () => {
    const root = installation();
    await seedClaim(root, true);
    rmSync(keyFile(root, journalRef));
    using _ids = neighbouringNtfsIds(journalFile(root));
    const seen = await built(platformAt(root), (context) =>
      Effect.gen(function* () {
        const before = (yield* statusOf(context)).readiness;
        replaced(journalFile(root));
        return { before, after: (yield* statusOf(context)).readiness };
      }),
    );
    expect(seen).toEqual({ before: "key_missing", after: "unknown" });
  });

  test("S7: a platform call needing a key_missing journal is refused before any dispatch", async () => {
    const root = installation();
    await seedAccounts(root);
    await seedClaim(root, true);
    rmSync(keyFile(root, journalRef));
    writeFileSync(path.join(root, "profiles.json"), JSON.stringify({ profiles: [{ id: "default", desktopControl: true }] }));
    const fixture = platformAt(root, { unavailable: (ref) => ref.purpose === "mirror" && ref.account === "a" });
    let dispatched = 0;
    const seams = Layer.mergeAll(
      Layer.succeed(Accounts)({ current: Effect.succeed([{ kind: "account", account: "a", integration: "site" }]) }),
      Layer.succeed(PlatformTools)({ current: Effect.succeed([{ name: "list", effect: "read", integration: "site" }]) }),
      Layer.succeed(PlatformDispatch)({ dispatch: () => Effect.sync(() => ++dispatched) }),
    );
    const seen = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const context = yield* Layer.build(fixture.platform);
          const { handles } = started(Context.get(context, Mirror));
          const borrowed = yield* Effect.exit(handles.borrow("a", () => Effect.void));
          yield* (yield* Profiles).setGrant(grant);
          const tool = yield* platformToolOf({ name: "list", description: "list", input: Schema.Struct({}), output: Schema.Struct({}), annotations: { readOnlyHint: true } }).pipe(Effect.provide(Layer.merge(seams, Layer.succeedContext(context))));
          const answer = yield* Effect.result(tool.run({ account: "a" }).pipe(Effect.provideService(Principal, actingAs("default"))));
          return { journal: (yield* statusOf(context)).readiness, a: storeStateOf(borrowed, true), call: Result.isFailure(answer) ? answer.failure._tag : "answered", dispatched };
        }),
      ).pipe(Effect.provide(layerProfiles(path.join(root, "profiles.json")))),
    );
    expect(seen).toEqual({ journal: "key_missing", a: "locked", call: "StoreLocked", dispatched: 0 });
  });

  test("S8a: the attempt adapter reads a settled write by intent and by id in its scope", async () => {
    const root = installation();
    const id = await seedClaim(root, true);
    const seen = await built(platformAt(root), (context) =>
      Effect.gen(function* () {
        const journal = Context.get(context, WriteJournal);
        const found = yield* journal.find(sendAuthority(), "i-1");
        const resolved = yield* journal.resolve(scope, id);
        return {
          found: Option.map(found, ({ record, settledAt }) => ({ state: record.state, settled: typeof settledAt === "number" })),
          resolved: Option.map(resolved, ({ record, settledAt, tool, account }) => ({ state: record.state, same: Option.isSome(found) && settledAt === found.value.settledAt, tool, account })),
          otherScope: yield* journal.resolve(scopeOf(Result.getOrThrow(profileOf("work"))), id),
          unused: yield* journal.find(sendAuthority(), "unused"),
        };
      }),
    );
    expect(seen).toEqual({
      found: Option.some({ state: "committed", settled: true }),
      resolved: Option.some({ state: "committed", same: true, tool: "send", account: "a" }),
      otherScope: Option.none(),
      unused: Option.none(),
    });
  });


  test("T4: a caller with the write grant on post alone gets no record of a write that send recorded, by intent and by handle", async () => {
    const root = installation();
    const id = await seedClaim(root, true);
    writeFileSync(path.join(root, "profiles.json"), JSON.stringify({ profiles: [{ id: "default", desktopControl: true }] }));
    const postOnly: Grant = { ...grant, tools: { kind: "named", names: ["post"] } };
    const seen = await built(platformAt(root), (context) =>
      Effect.gen(function* () {
        yield* (yield* Profiles).setGrant(postOnly);
        const seams = Layer.mergeAll(
          Layer.succeed(Accounts)({ current: Effect.succeed([{ kind: "account", account: "a", integration: "site" }]) }),
          Layer.succeed(PlatformTools)({
            current: Effect.succeed([
              { name: "send", effect: "write", integration: "site" },
              { name: "post", effect: "write", integration: "site" },
            ]),
          }),
          Layer.succeedContext(context),
        );
        const tools = yield* Effect.provide(actionTools, seams);
        const show = tools.find(({ definition }) => definition.name === "ownmcp_attempt_show");
        if (show === undefined) return yield* Effect.die(new Error("The engine lists no attempt show tool."));
        const read = (input: Schema.Json) => Effect.map(Effect.result(show.run(input).pipe(Effect.provideService(Principal, actingAs("default")))), (result) => (Result.isFailure(result) ? result.failure._tag : result.success));
        return [yield* read({ tool: "post", account: "a", intentId: "i-1" }), yield* read({ attemptId: id })];
      }).pipe(Effect.provide(layerProfiles(path.join(root, "profiles.json")))),
    );
    expect(seen).toEqual(["GrantDenied", "GrantDenied"]);
  });

  test("S8b: the attempt adapter over a key_missing journal fails StoreLocked", async () => {
    const root = installation();
    const id = await seedClaim(root, true);
    rmSync(keyFile(root, journalRef));
    const seen = await built(platformAt(root), (context) =>
      Effect.gen(function* () {
        const journal = Context.get(context, WriteJournal);
        return [(yield* Effect.flip(journal.find(sendAuthority(), "i-1")))._tag, (yield* Effect.flip(journal.resolve(scope, id)))._tag];
      }),
    );
    expect(seen).toEqual(["StoreLocked", "StoreLocked"]);
  });

  test("S8c: the attempt adapter over a closed connection fails OutcomeUnknown", async () => {
    const root = installation();
    await seedClaim(root, true);
    const journal = await built(platformAt(root), (context) => Effect.succeed(Context.get(context, WriteJournal)));
    const found = await Effect.runPromise(Effect.result(journal.find(sendAuthority(), "i-1")));
    expect(Result.isFailure(found) ? found.failure._tag : "found").toBe("OutcomeUnknown");
  });

  test("S9a: darwin with its production credentials opens no store and writes no key", async () => {
    const root = installation();
    await seedAccounts(root);
    await seedClaim(root, true);
    const fixture = platformAt(root, { platform: "darwin", credentials: held });
    const seen = await built(fixture, (context) => Effect.map(statusOf(context), ({ readiness }) => ({ mirror: Context.get(context, Mirror)._tag, journal: readiness })));
    expect({ ...seen, opens: fixture.opens(), keyCreations: fixture.keyCreations() }).toEqual({ mirror: "Unavailable", journal: "locked", opens: 0, keyCreations: 0 });
  });

  test("S9b: darwin with file credentials refuses the journal and every mirror store", async () => {
    const root = installation();
    await seedAccounts(root);
    await seedClaim(root, true);
    const fixture = platformAt(root, { platform: "darwin" });
    const seen = await built(fixture, (context) =>
      Effect.gen(function* () {
        const { handles } = started(Context.get(context, Mirror));
        return { journal: (yield* statusOf(context)).readiness, a: refusalOf(yield* Effect.exit(handles.borrow("a", () => Effect.void))) };
      }),
    );
    const stores = [journalFile(root), mirrorLayout(root).fileOf("a", "g1"), mirrorLayout(root).fileOf("b", "g1")].map((file) => fixture.opens(file));
    expect({ ...seen, stores, keyCreations: fixture.keyCreations() }).toEqual({ journal: "locked", a: "StoreLocked", stores: [0, 0, 0], keyCreations: 0 });
  });

  test("S10: a recovery that fills the journal and a broken journal stay distinct", async () => {
    const root = installation();
    await withJournal(root, "fresh", (journal) =>
      Effect.gen(function* () {
        for (let index = 0; index < 145; index++) yield* journal.handoff(yield* claimed(journal, `i-${index}`), Effect.void);
      }),
    );
    const ceiling = (file: string, connection: Connection) => {
      if (file === journalFile(root)) pragma(connection, `PRAGMA max_page_count = ${pragma(connection, "PRAGMA page_count")}`);
    };
    const full = await built(platformAt(root, { afterOpen: ceiling }), (context) => Effect.all({ status: statusOf(context), used: usedOf(context) }));
    dropHistory(root);
    const broken = await built(platformAt(root), (context) => Effect.all({ status: statusOf(context), used: usedOf(context) }));
    expect({ readiness: full.status.readiness, cause: full.status.cause, used: full.used }).toEqual({ readiness: "unknown", cause: { _tag: "StorageFull", store: "the device journal", limit: "pageCeiling" }, used: locked });
    expect({ readiness: broken.status.readiness, storageFull: tagOf(broken.status.cause) === "StorageFull", used: broken.used }).toEqual({ readiness: "unknown", storageFull: false, used: locked });
  });
});

const sealable = process.platform !== "win32" && process.getuid?.() !== 0;

const unicodeMissing = Layer.effect(Unicode)(Effect.fail(new UnicodeUnavailable({ reason: "Absent", path: "/missing/libownmcp-icu", detail: "no file exists at this path" })));

describe("the device journal keeps its own failure classes", () => {
  for (const accounts of [true, false]) {
    test.skipIf(!sealable)(`S4d: an unreadable journal directory ${accounts ? "with" : "without"} accounts is unknown and gets no new key`, async () => {
      const root = installation();
      if (accounts) await seedAccounts(root);
      const id = await seedClaim(root, true);
      const storage = path.dirname(journalFile(root));
      const fixture = platformAt(root);
      chmodSync(storage, 0o000);
      const seen = await built(fixture, (context) =>
        Effect.gen(function* () {
          const status = yield* statusOf(context);
          const journal = Context.get(context, WriteJournal);
          return {
            mirror: Context.get(context, Mirror)._tag,
            readiness: status.readiness,
            cause: codeOf(status.cause),
            used: yield* usedOf(context),
            find: (yield* Effect.flip(journal.find(sendAuthority(), "i-1")))._tag,
            resolve: (yield* Effect.flip(journal.resolve(scope, id)))._tag,
          };
        }),
      ).finally(() => chmodSync(storage, 0o700));
      const reopened = await withJournal(root, "retained", (journal) => Effect.map(journal.attemptInScope(scope, id), Option.map(({ attempt }) => attempt.state)));
      expect({ ...seen, keyCreations: fixture.keyCreations(), reopened }).toEqual({
        mirror: accounts ? "Started" : "Absent",
        readiness: "unknown",
        cause: "EACCES",
        used: locked,
        find: "StoreLocked",
        resolve: "StoreLocked",
        keyCreations: 0,
        reopened: Option.some("committed"),
      });
    });
  }

  test("S4e: a mirror without its Unicode library leaves the journal to recover", async () => {
    const root = installation();
    await seedAccounts(root);
    const id = await seedClaim(root, false);
    const seen = await built(platformAt(root, { unicode: unicodeMissing }), (context) =>
      Effect.gen(function* () {
        const mirror = Context.get(context, Mirror);
        const found = yield* Context.get(context, WriteJournal).resolve(scope, id);
        return { mirror: mirror._tag === "Unavailable" && mirror.detail.startsWith("UnicodeUnavailable"), readiness: (yield* statusOf(context)).readiness, state: Option.map(found, ({ record }) => record.state) };
      }),
    );
    expect(seen).toEqual({ mirror: true, readiness: "ready", state: Option.some("maybe_committed") });
  });

  test("S4f: a mirror without its Unicode library leaves a journal without key key_missing", async () => {
    const root = installation();
    await seedAccounts(root);
    await seedClaim(root, false);
    rmSync(keyFile(root, journalRef));
    const seen = await built(platformAt(root, { unicode: unicodeMissing }), (context) =>
      Effect.gen(function* () {
        const mirror = Context.get(context, Mirror);
        const status = yield* statusOf(context);
        return { mirror: mirror._tag === "Unavailable" && mirror.detail.startsWith("UnicodeUnavailable"), readiness: status.readiness, cause: refusalOf(Exit.fail(status.cause)) };
      }),
    );
    expect(seen).toEqual({ mirror: true, readiness: "key_missing", cause: "StoreRefused KeyMissing" });
  });

  const plantedRun = async (options: Parameters<typeof platformAt>[1] = {}) => {
    const root = installation();
    await seedAccounts(root);
    await built(platformAt(root), (context) =>
      Effect.gen(function* () {
        const { handles } = started(Context.get(context, Mirror));
        const device = Context.get(context, DeviceJournal);
        for (const account of ["a", "b"]) {
          const claim = yield* device.use((journal) => Effect.map(journal.admit(budgetOf(), writeOf({ account, invalidates: [`message:k${account}`] })), ({ claim }) => claim.id));
          yield* handles.borrow(account, ({ mirror }) => mirror.put(cacheRow(`k${account}`, `stale zebra ${account}`, 0)));
          yield* device.use((journal) => journal.handoff(claim, Effect.void));
        }
      }),
    );
    const fixture = platformAt(root, options);
    const seen = await built(fixture, () =>
      Effect.sync(() => ({
        opens: fixture.opens(),
        stores: Object.fromEntries(
          ["a", "b"].map((account) => [
            account,
            {
              rows: storeRows(root, account, `SELECT count(*) FROM entity WHERE id = 'k${account}'`)[0]?.[0],
              postings: storeRows(root, account, "SELECT (SELECT count(*) FROM search_text_a WHERE text LIKE 'stale%') + (SELECT count(*) FROM search_text_b WHERE text LIKE 'stale%')")[0]?.[0],
            },
          ]),
        ),
      })),
    );
    return seen;
  };

  test("S11: the start reconciles every account's store before it serves", async () => {
    expect(await plantedRun()).toEqual({ opens: 4, stores: { a: { rows: 0, postings: 0 }, b: { rows: 0, postings: 0 } } });
  });

  test("S11: a store that cannot open keeps its row and the others are reconciled", async () => {
    const seen = await plantedRun({ unavailable: (ref) => ref.purpose === "mirror" && ref.account === "a" });
    expect(seen.stores).toEqual({ a: { rows: 1, postings: 1 }, b: { rows: 0, postings: 0 } });
  });

  test("S12: a key_missing journal holds fenced cache rows and serves log rows", async () => {
    const root = installation();
    await seedAccounts(root);
    await built(platformAt(root), (context) =>
      Effect.gen(function* () {
        const { handles } = started(Context.get(context, Mirror));
        yield* handles.borrow("a", ({ mirror }) => Effect.andThen(mirror.put(cacheRow("c", "cached zebra", 0)), mirror.verified("message", 0, 10)));
      }),
    );
    rmSync(keyFile(root, journalRef));
    const seen = await built(platformAt(root), (context) =>
      Effect.gen(function* () {
        const { handles } = started(Context.get(context, Mirror));
        return yield* handles.borrow("a", ({ mirror, sql }) =>
          Effect.gen(function* () {
            const log = yield* search({ query: "marker", accounts: [{ account: "a", scopes: ["granted"], mirror }] });
            const cached = yield* search({ query: "cached", accounts: [{ account: "a", scopes: ["message"], mirror }], interval: { start: 0, end: 10 } });
            return {
              readiness: (yield* statusOf(context)).readiness,
              log: (yield* mirror.get("message", markerId("a")))?.body,
              logHits: log.hits.map((hit) => hit.id),
              cache: yield* mirror.get("message", "c"),
              cachedHits: cached.hits.length,
              negative: cached.negative,
              kept: (yield* sql`SELECT 1 FROM entity WHERE id = 'c'`).length,
            };
          }),
        );
      }),
    );
    expect(seen).toEqual({ readiness: "key_missing", log: markerBody("a"), logHits: [markerId("a")], cache: undefined, cachedHits: 0, negative: false, kept: 1 });
  });
});
