import { afterEach, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Grant } from "@ownmcp.dev/contracts/grant";
import { layerDispatch, makeDispatcher, region, settingsOf, type WriteBinding } from "@ownmcp.dev/core/dispatcher";
import { ExecutorLease, fixedLease } from "@ownmcp.dev/core/executor";
import { type Authority, checkGrant, isWrite, principalOf, profileOf, scopeOf } from "@ownmcp.dev/core/grant";
import { type Journal, makeJournal } from "@ownmcp.dev/core/journal";
import { traceOf } from "@ownmcp.dev/core/log";
import { fenceOf, filled, MirrorAnswers } from "@ownmcp.dev/core/mirror-answers";
import type { MirrorPages } from "@ownmcp.dev/core/mirror-pages";
import { type PageRule, pageStoreOf, withPages } from "@ownmcp.dev/core/page-store";
import { compileRecipe } from "@ownmcp.dev/core/recipe";
import { type CredentialRef, ready, storeStateOf, unavailable } from "@ownmcp.dev/mirror/credential";
import { StoreLocked } from "@ownmcp.dev/mirror/gate";
import { search } from "@ownmcp.dev/mirror/search";
import { StoreRefused } from "@ownmcp.dev/mirror/store";
import { Unicode, UnicodeUnavailable } from "@ownmcp.dev/mirror/unicode";
import { Cause, Clock, Context, Deferred, Duration, Effect, Exit, Fiber, Layer, Option, PubSub, Result, type Schema, type Scope } from "effect";
import { TestClock } from "effect/testing";
import { always, granted, limitsOf, session, site, writeBinding } from "../../../packages/core/test/dispatch.ts";
import { budgetOf, writeOf } from "../../../packages/core/test/journal-store.ts";
import { makeOrigin } from "../../../packages/core/test/origin.ts";
import { type Enrolled, Installed, layerAccounts } from "../src/accounts.ts";
import { actionTools, platformToolOf } from "../src/actions.ts";
import { Accounts, PlatformTools, WriteJournal } from "../src/admission.ts";
import { showSetup } from "../src/client-setup.ts";
import { Mirror, type MirrorState, openFence, stores } from "../src/daemon.ts";
import { mirrorLayout } from "../src/mirror-layout.ts";
import { type AccountLease, type PlatformCall, PlatformDispatcher, layerPlatformDispatcher } from "../src/dispatch.ts";
import { layerSettings } from "../src/settings.ts";
import { EngineFenced } from "../src/errors.ts";
import { AuthorityGate } from "../src/gate.ts";
import { DeviceJournal, DeviceStores, DispatchJournal, journalFile, SettingsFile, settingsFile } from "../src/platform.ts";
import { accountsOf, layerNoAccounts, mirrorIn } from "./admission-seams.ts";
import { privateOnWindows } from "./configurator-fixture.ts";
import { regranted } from "./grants.ts";
import { actingAs, layerProfiles, owner, Principal, Profiles } from "../src/profiles.ts";
import { fileCredentials, keyFile, markerBody, markerId, nativeCarrier, servicesAt, unicode } from "./mirror-start.ts";
import {
  cacheRow,
  actionOver,
  callAction,
  type Connection,
  enrolled,
  enrolmentOf,
  fixtureRecipe,
  fixtureSite,
  platformAt,
  registryOf,
  runDaemon,
  scriptedLease,
  seedAccounts,
  shifted,
  sourceWith,
  storeRows,
  testEndpoint,
  withJournal,
} from "./platform-engine.ts";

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

const grant: Grant = { principal: { entry: "stdio", profile: "default" }, selection: { kind: "allAccounts", defaultLevel: "readWrite" }, newTools: "level", known: [], entries: [] };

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

type Platform = Context.Context<Mirror | DeviceStores | DeviceJournal | DispatchJournal | WriteJournal | MirrorAnswers | MirrorPages | SettingsFile>;

const built = <A, E>(fixture: Fixture, use: (context: Platform) => Effect.Effect<A, E, Unicode | Scope.Scope>) =>
  Effect.runPromise(Effect.scoped(Effect.flatMap(Layer.build(fixture.platform), use)).pipe(Effect.provideService(Unicode, unicode)));

const beforeAnyAccount = (fixture: Fixture): Fixture => ({ ...fixture, platform: fixture.platform.pipe(Layer.provide(registryOf([]))) });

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

const keyless = { failure: { _tag: "StoreRefused", reason: "key_missing" }, work: 0 };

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

const dispatcherOver = (context: Platform, accounts: ReadonlyArray<Enrolled>, lease: AccountLease["Service"]) =>
  Effect.map(Layer.build(layerPlatformDispatcher.pipe(Layer.provide(Layer.merge(layerAccounts, layerSettings)), Layer.provide(Layer.merge(Layer.succeedContext(context), enrolmentOf(sourceWith(accounts), lease))))), (built) =>
    Context.get(built, PlatformDispatcher),
  );

const whoamiOn = (account: string): PlatformCall => ({ tool: "whoami", account, input: {}, controls: {} });

const whoami = Option.getOrThrow(Option.fromNullishOr(Result.getOrThrow(compileRecipe(fixtureRecipe, { account: "a", device: "", generation: 0, subject: "a" })).definitions.find(({ name }) => name === "whoami")));

const answerOf = <A>(result: Result.Result<A, { readonly _tag: string }>) => (Result.isSuccess(result) ? result.success : result.failure._tag);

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
      const reply = callAction(target, "status show", {});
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

  test("S3: a start without a fence store creates the fence, the installation id, the registry of accounts and the client journal, and leaves an empty storage inventory", async () => {
    const root = installation();
    privateOnWindows(root);
    const fixture = platformAt(root);
    const target = testEndpoint(installation());
    const daemonRun = runDaemon(fixture.place, target);
    await daemonRun.announced;
    const storage = await callAction(target, "storage show", {});
    const listed = readdirSync(root).sort();
    await daemonRun.stop();
    expect({ listed, storage, keyCreations: fixture.keyCreations() }).toEqual({ listed: ["accounts.sqlite", "accounts.sqlite-shm", "accounts.sqlite-wal", "clients.sqlite", "clients.sqlite-shm", "clients.sqlite-wal", "engine.fence", "installation"], storage: { destinations: [], selections: [], accounts: [], other: { apparent: { unknown: "notReported" }, allocated: { unknown: "notReported" } } }, keyCreations: 0 });
  });

  test("S4a: a start beside an account creates no journal, no settings store and no key", async () => {
    const root = installation();
    await withFence(root);
    const fixture = platformAt(root);
    const status = await built(fixture, statusOf);
    expect({ status, created: fixture.createdKeys(), files: [journalFile(root), settingsFile(root)].filter((file) => existsSync(file)) }).toEqual({ status: { readiness: "missing", cause: { _tag: "StoreMissing", store: "journal" } }, created: [], files: [] });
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
          const { handles } = started(mirrorIn(context));
          const a = refusalOf(yield* Effect.exit(handles.borrow("a", ({ mirror }) => mirror.get("message", markerId("a")))));
          const counts = { opens: fixture.opens(file), mirrorKeys: fixture.createdKeys().filter((created) => created.startsWith("mirror/")).length };
          const b = yield* handles.borrow("b", ({ mirror }) => mirror.get("message", markerId("b")));
          return { a, counts, b: b?.body };
        }),
      );
      expect({ a: seen.a, b: seen.b, hashes: [hash(file), hash(`${file}-wal`)] }).toEqual({ a: refusal, b: markerBody("b"), hashes: before });
      if (refusal === "StoreRefused KeyMissing") expect(seen.counts).toEqual({ opens: 0, mirrorKeys: 0 });
    });
  }

  test("S6a: a key_missing journal leaves log rows readable", async () => {
    const root = installation();
    await seedAccounts(root);
    await seedClaim(root, true);
    rmSync(keyFile(root, journalRef));
    const seen = await built(platformAt(root), (context) =>
      Effect.gen(function* () {
        const { handles } = started(mirrorIn(context));
        const row = yield* handles.borrow("a", ({ mirror }) => mirror.get("message", markerId("a")));
        const page = yield* handles.borrow("a", ({ mirror }) => search({ query: "zebra", accounts: [{ account: "a", scopes: ["granted"], mirror }] }));
        return { status: (yield* statusOf(context)).readiness, used: yield* usedOf(context), row: row?.body, hits: page.hits.map((hit) => hit.id) };
      }),
    );
    expect(seen).toEqual({ status: "key_missing", used: keyless, row: markerBody("a"), hits: [markerId("a")] });
  });

  test("a new row of a started account gives a hint with the name of the account", async () => {
    const root = installation();
    await seedAccounts(root);
    const hints = await built(platformAt(root), (context) =>
      Effect.gen(function* () {
        const { handles, wakes } = started(mirrorIn(context));
        const heard = yield* PubSub.subscribe(wakes);
        yield* handles.borrow("b", ({ mirror }) => mirror.put({ ...cacheRow("new", "body", 1), retention: { class: "log" } }));
        return yield* PubSub.takeUpTo(heard, 10);
      }),
    );
    expect(hints).toEqual(["b"]);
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
    expect(seen).toEqual({ before: "key_missing", opens: 0, after: "unknown", used: keyless });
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
    const { lease, acquired } = scriptedLease(() => Effect.succeed(fixtureSite().executor));
    const seen = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const context = yield* Layer.build(fixture.platform);
          const { handles } = started(mirrorIn(context));
          const borrowed = yield* Effect.exit(handles.borrow("a", () => Effect.void));
          yield* regranted(grant);
          const tool = yield* platformToolOf(whoami).pipe(Effect.provideServiceEffect(PlatformDispatcher, dispatcherOver(context, [enrolled("a")], lease)));
          const answer = yield* Effect.result(tool.run({ account: "a" }).pipe(Effect.provideService(Principal, actingAs("default"))));
          return { journal: (yield* statusOf(context)).readiness, a: storeStateOf(borrowed, true), call: Result.isFailure(answer) ? answer.failure._tag : "answered", dispatched: acquired().length };
        }),
      ).pipe(Effect.provide(layerProfiles(path.join(root, "profiles.json")).pipe(Layer.provide(layerNoAccounts)))),
    );
    expect(seen).toEqual({ journal: "key_missing", a: "locked", call: "StoreRefused", dispatched: 0 });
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
    const postOnly: Grant = { ...grant, newTools: "off", known: ["post"] };
    const seen = await built(platformAt(root), (context) =>
      Effect.gen(function* () {
        yield* regranted(postOnly);
        const seams = Layer.mergeAll(
          accountsOf([{ kind: "account", account: "a", integration: "site" }]),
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
        const read = (input: Schema.Json) => Effect.map(Effect.result(Effect.map(show.run(input), ({ value }) => value).pipe(Effect.provideService(Principal, actingAs("default")))), (result) => (Result.isFailure(result) ? result.failure._tag : result.success));
        return [yield* read({ tool: "post", account: "a", intentId: "i-1" }), yield* read({ attemptId: id })];
      }).pipe(Effect.provide(layerProfiles(path.join(root, "profiles.json")).pipe(Layer.provide(layerNoAccounts)))),
    );
    expect(seen).toEqual(["GrantDenied", "GrantDenied"]);
  });

  test("S8b: the attempt adapter over a key_missing journal fails StoreRefused", async () => {
    const root = installation();
    const id = await seedClaim(root, true);
    rmSync(keyFile(root, journalRef));
    const seen = await built(platformAt(root), (context) =>
      Effect.gen(function* () {
        const journal = Context.get(context, WriteJournal);
        return [(yield* Effect.flip(journal.find(sendAuthority(), "i-1")))._tag, (yield* Effect.flip(journal.resolve(scope, id)))._tag];
      }),
    );
    expect(seen).toEqual(["StoreRefused", "StoreRefused"]);
  });

  test("S8c: the attempt adapter over a closed connection fails OutcomeUnknown", async () => {
    const root = installation();
    await seedClaim(root, true);
    const journal = await built(platformAt(root), (context) => Effect.succeed(Context.get(context, WriteJournal)));
    const found = await Effect.runPromise(Effect.result(journal.find(sendAuthority(), "i-1")));
    expect(Result.isFailure(found) ? found.failure._tag : "found").toBe("OutcomeUnknown");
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

test("the log text of a full journal and of a journal without a table tells which is which", async () => {
  const traced = (statement: string) => {
    const root = installation();
    return withJournal(root, "fresh", () => Effect.void).then(() =>
      Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const sql = yield* stores.journal(journalFile(root), "retained");
            yield* sql.unsafe(statement);
            const journal = makeJournal(sql);
            const failed = yield* Effect.exit(Effect.forEach(Array.from({ length: 200 }, (_, index) => `i-${index}`), (intent) => Effect.flatMap(claimed(journal, intent), (id) => journal.handoff(id, Effect.void))));
            return traceOf(errorOf(failed));
          }),
        ).pipe(Effect.provide(servicesAt(root))),
      ),
    );
  };
  const [full, broken] = [await traced("PRAGMA max_page_count = 1"), await traced("DROP TABLE cooldown")];
  expect({ full, broken }).toEqual({ full: expect.stringMatching(/ code 13 errno 13 osErrno \d+ operation \w+/), broken: expect.stringMatching(/ code 1 errno 1 osErrno \d+ operation prepare/) });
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
      const seen = await built(accounts ? fixture : beforeAnyAccount(fixture), (context) =>
        Effect.gen(function* () {
          const status = yield* statusOf(context);
          const journal = Context.get(context, WriteJournal);
          return {
            mirror: mirrorIn(context)._tag,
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
        const mirror = mirrorIn(context);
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
        const mirror = mirrorIn(context);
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
        const { handles } = started(mirrorIn(context));
        const device = Context.get(context, DeviceJournal);
        for (const account of ["a", "b"]) {
          const claim = yield* device.use((journal) => Effect.map(journal.admit(budgetOf(), writeOf({ account, invalidates: [`message:k${account}`] })), ({ claim }) => claim.id));
          yield* handles.borrow(account, ({ mirror }) => mirror.put(cacheRow(`k${account}`, `stale zebra ${account}`, 0)));
          yield* device.use((journal) => journal.handoff(claim, Effect.void));
        }
      }),
    );
    const fixture = platformAt(root, options);
    const seen = await built({ ...fixture, platform: fixture.platform.pipe(Layer.provide(registryOf(["a", "b"]))) }, () =>
      Effect.sync(() => ({
        opens: fixture.opens() - fixture.opens(settingsFile(root)),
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
    expect(await plantedRun()).toEqual({ opens: 6, stores: { a: { rows: 0, postings: 0 }, b: { rows: 0, postings: 0 } } });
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
        const { handles } = started(mirrorIn(context));
        yield* handles.borrow("a", ({ mirror }) => Effect.andThen(mirror.put(cacheRow("c", "cached zebra", 0)), mirror.verified({ scope: "message", entity: "message", start: 0, end: 10, fenceEpoch: 0, kind: "searchable", members: [] })));
      }),
    );
    rmSync(keyFile(root, journalRef));
    const seen = await built(platformAt(root), (context) =>
      Effect.gen(function* () {
        const { handles } = started(mirrorIn(context));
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

describe("the platform dispatch runs behind the device journal", () => {
  test("S13: one start with a retained fence and journal builds the carrier and the credentials once", async () => {
    const root = installation();
    await seedAccounts(root);
    await seedClaim(root, true);
    const fixture = platformAt(root);
    const seen = await built(fixture, (context) => Effect.map(statusOf(context), ({ readiness }) => ({ mirror: mirrorIn(context)._tag, journal: readiness })));
    expect({ ...seen, builds: fixture.builds() }).toEqual({ mirror: "Started", journal: "ready", builds: { carrier: 1, credentials: 1 } });
  });

  test("C1: a claim that invalidates a key being filled starts its send after the fill, and the fill stores no answer", async () => {
    const root = installation();
    await seedAccounts(root);
    const filling = Deferred.makeUnsafe<void>();
    const release = Deferred.makeUnsafe<void>();
    const fixture = platformAt(root, { beforePut: Effect.andThen(Deferred.succeed(filling, undefined), Deferred.await(release)) });
    const seen = await built(fixture, (context) =>
      Effect.gen(function* () {
        const answers = Context.get(context, MirrorAnswers);
        const journals = Context.get(context, DispatchJournal);
        const journal = yield* journals.use(Effect.succeed);
        const same = journal === (yield* journals.use(Effect.succeed));
        const claim = yield* claimed(journal, "held");
        const now = Date.now();
        const fill = yield* Effect.forkChild(answers.update("a", "message", "old", filled({ digest: "d", body: "X", readAt: now, end: now, epoch: 0, maxAgeMs: 60_000, scope: "message", text: "X", attribution: { author: null } })));
        yield* Deferred.await(filling);
        const log: Array<string> = [];
        const sending = yield* Effect.forkChild(journal.handoff(claim, Effect.sync(() => void log.push("send"))));
        yield* Effect.sleep("100 millis");
        const during = [...log];
        yield* Deferred.succeed(release, undefined);
        yield* Fiber.join(fill);
        yield* Fiber.join(sending);
        return { same, during, after: [...log], answer: Option.isSome(yield* answers.get("a", "message", "old")) };
      }),
    );
    expect(seen).toEqual({ same: true, during: [], after: ["send"], answer: false });
  });

  describe("the stored pages of a person", () => {
    const at = (key: string, page = "overview"): PageRule => ({ page, entity: "person", key, address: `https://people.example/in/${key}/`, digest: "d", maxAgeMs: 60_000 });
    const readOf = (key: string, more = {}) => ({ landing: `https://people.example/in/${key}/`, fields: { name: "Ada Test" }, regions: { main: { text: "Engineer", links: [] } }, entries: 0, ...more });
    const pagesOf = <A>(use: (parts: Effect.Success<ReturnType<typeof parted>>) => Effect.Effect<A, unknown>) => {
      const root = installation();
      return seedAccounts(root).then(() => built(platformAt(root), (context) => Effect.flatMap(parted(context), use)));
    };
    const parted = (context: Platform) =>
      Effect.gen(function* () {
        const journal = yield* Context.get(context, DispatchJournal).use(Effect.succeed);
        const storeOf = (account: string) => pageStoreOf(Context.get(context, MirrorAnswers), journal, account);
        const now = Date.now();
        const store = storeOf("a");
        let reads = 0;
        const keepAt = (rule: PageRule, epoch: number, more = {}) =>
          Effect.suspend(() => {
            reads += 1;
            return store.keep(rule, { read: readOf(rule.key, more), readAt: now + reads, end: now + reads }, epoch);
          });
        const keep = (rule: PageRule, more = {}) => Effect.flatMap(store.epochOf(rule), (epoch) => keepAt(rule, epoch, more));
        const held = (rules: ReadonlyArray<PageRule>, from = store, time = now) => Effect.map(from.stored(rules, time), (found) => [...found.keys()]);
        const invited = (key: string) =>
          Effect.map(journal.admit(budgetOf(), writeOf({ account: "a", scope, intent: `invite-${key}`, tool: "invite", invalidates: withPages([at(key), at(key, "skills")], [{ entity: "person", key: () => key }]).map((ref) => fenceOf(ref.entity, ref.key(null))) })), ({ claim }) => ({
            send: journal.handoff(claim.id, Effect.void),
            settle: journal.settle(claim.id, { outcome: "committed" }, "succeeded"),
          }));
        return { now, store, storeOf, keep, keepAt, held, invited };
      });

    test("answer with what was read until they are too old or the page is described in another way", async () => {
      const seen = await pagesOf(({ now, store, keep, held }) =>
        Effect.gen(function* () {
          yield* keep(at("ada"));
          const found = (yield* store.stored([at("ada")], now)).get("overview")?.read;
          return { found, otherDigest: yield* held([{ ...at("ada"), digest: "e" }]), tooOld: yield* held([at("ada")], store, now + 61_000) };
        }),
      );
      expect(seen).toEqual({ found: readOf("ada"), otherDigest: [], tooOld: [] });
    });

    test("are all stale after a change of that person, also under other letters, and are stored again when they are read after it", async () => {
      const both = [at("ada"), at("ada", "skills")];
      const seen = await pagesOf(({ keep, held, invited }) =>
        Effect.gen(function* () {
          yield* Effect.forEach([...both, at("pat")], (rule) => keep(rule));
          const before = yield* held(both);
          const change = yield* invited("Ada");
          yield* Effect.andThen(change.send, change.settle);
          const after = { ada: yield* held(both), pat: yield* held([at("pat")]) };
          yield* Effect.forEach(both, (rule) => keep(rule));
          return { before, after, again: yield* held(both) };
        }),
      );
      expect(seen).toEqual({ before: ["overview", "skills"], after: { ada: [], pat: ["overview"] }, again: ["overview", "skills"] });
    });

    test("leave out a page that was being read when the change began, whether the change still runs or is done", async () => {
      const seen = await pagesOf(({ store, keepAt, held, invited }) =>
        Effect.gen(function* () {
          const begun = yield* store.epochOf(at("ada"));
          const change = yield* invited("ada");
          yield* change.send;
          yield* keepAt(at("ada"), begun);
          yield* keepAt(at("ada", "skills"), yield* store.epochOf(at("ada", "skills")));
          const running = yield* held([at("ada"), at("ada", "skills")]);
          yield* change.settle;
          yield* keepAt(at("ada"), begun);
          return { running, done: yield* held([at("ada")]) };
        }),
      );
      expect(seen).toEqual({ running: [], done: [] });
    });

    test("leave out a page that led to another address, answered for other letters, or was still loading", async () => {
      const seen = await pagesOf(({ keep, held }) =>
        Effect.gen(function* () {
          yield* keep(at("member-7"), { landing: "https://people.example/in/ada/" });
          yield* keep(at("kim"), { unsettled: true });
          yield* keep(at("lou"));
          return { member: yield* held([at("member-7")]), loading: yield* held([at("kim")]), letters: yield* held([at("LOU")]), own: yield* held([at("lou")]) };
        }),
      );
      expect(seen).toEqual({ member: [], loading: [], letters: [], own: ["overview"] });
    });

    test("stay with the account that read them", async () => {
      const seen = await pagesOf(({ storeOf, keep, held }) => Effect.andThen(keep(at("ada")), Effect.all({ a: held([at("ada")]), b: held([at("ada")], storeOf("b")) })));
      expect(seen).toEqual({ a: ["overview"], b: [] });
    });
  });

  test.skipIf(process.platform === "win32")("C3: a journal replaced after the start refuses the next platform call before any lease", async () => {
    const root = installation();
    await seedAccounts(root);
    await seedClaim(root, true);
    const { lease, acquired } = scriptedLease(() => Effect.succeed(fixtureSite().executor));
    const seen = await built(platformAt(root), (context) =>
      Effect.gen(function* () {
        const { call } = yield* dispatcherOver(context, [enrolled("a")], lease);
        const before = answerOf(yield* Effect.result(Effect.map(call(whoamiOn("a"), owner), ({ value }) => value)));
        replaced(journalFile(root));
        const after = answerOf(yield* Effect.result(Effect.map(call(whoamiOn("a"), owner), ({ value }) => value)));
        return { before, after, acquired: acquired().length };
      }),
    );
    expect(seen).toEqual({ before: { id: "a" }, after: "StoreLocked", acquired: 1 });
  });

  for (const retained of [false, true]) {
    test(`C11: an account without a fence store ${retained ? "and with a retained, ready journal " : ""}gets StoreMissing for a live read and no lease`, async () => {
      const root = installation();
      if (retained) await seedClaim(root, true);
      const { lease, acquired } = scriptedLease(() => Effect.succeed(fixtureSite().executor));
      const seen = await built(platformAt(root), (context) =>
        Effect.gen(function* () {
          const { call } = yield* dispatcherOver(context, [enrolled("a")], lease);
          const answer = answerOf(yield* Effect.result(Effect.map(call(whoamiOn("a"), owner), ({ value }) => value)));
          return { mirror: mirrorIn(context)._tag, journal: (yield* statusOf(context)).readiness, answer, acquired: acquired().length };
        }),
      );
      expect(seen).toEqual({ mirror: "Unavailable", journal: retained ? "ready" : "missing", answer: "StoreMissing", acquired: 0 });
    });
  }

  test("C13: a write behind a fill that never ends releases a waiting setter at the loss point and sends no mutation", async () => {
    const root = installation();
    await seedAccounts(root);
    const filling = Deferred.makeUnsafe<void>();
    const fixture = platformAt(root, { beforePut: Effect.andThen(Deferred.succeed(filling, undefined), Effect.never) });
    const settle = Effect.forEach(Array.from({ length: 60 }), () => Effect.yieldNow, { discard: true });
    const seen = await built(fixture, (context) =>
      Effect.gen(function* () {
        const answers = Context.get(context, MirrorAnswers);
        const journal = yield* Context.get(context, DispatchJournal).use(Effect.succeed);
        const now = yield* Clock.currentTimeMillis;
        yield* Effect.forkChild(answers.update("a", "message", "old", filled({ digest: "d", body: "X", readAt: now, end: now, epoch: 0, maxAgeMs: 60_000, scope: "message", text: "X", attribution: { author: null } })));
        yield* Deferred.await(filling);
        const profiles = yield* Profiles;
        yield* regranted(grant);
        const principal = Result.getOrThrow(principalOf(grant.principal));
        const read = Effect.map(profiles.grant(grant.principal), (current) => ({ principal, grant: current, accounts: [{ kind: "account" as const, account: "a", integration: "fixture" }], tools: granted.tools }));
        const entered = Deferred.makeUnsafe<void>();
        const watched: Journal = { ...journal, handoff: (...args) => Effect.andThen(Deferred.succeed(entered, undefined), journal.handoff(...args)) };
        const origin = makeOrigin(site());
        const binding: WriteBinding = { ...writeBinding, invalidates: [{ entity: "message", key: () => "old" }] };
        const dispatcher = yield* makeDispatcher<never>(watched, settingsOf(limitsOf(), always), { message_send: binding }, { ...session, account: "a", scope, authorities: region((yield* AuthorityGate).holding(grant.principal), read) }).pipe(
          Effect.provideService(ExecutorLease, fixedLease(origin.executor)),
          Effect.provideService(MirrorAnswers, answers),
          Effect.provide(layerDispatch),
        );
        const writing = yield* Effect.forkChild(Effect.result(Effect.map(dispatcher.dispatch({ tool: "message_send", input: { text: "hi" } }), ({ value }) => value)));
        yield* Deferred.await(entered);
        const zero = yield* Clock.currentTimeMillis;
        let returned: number | null = null;
        yield* Effect.forkChild(
          Effect.andThen(
            regranted(grant),
            Effect.flatMap(Clock.currentTimeMillis, (at) => Effect.sync(() => void (returned = at - zero))),
          ),
          { startImmediately: true },
        );
        yield* settle;
        const samples = yield* Effect.forEach([59_999, 1, 1], (step) =>
          Effect.gen(function* () {
            yield* TestClock.adjust(step);
            yield* settle;
            return [(yield* Clock.currentTimeMillis) - zero, returned] as const;
          }),
        );
        const result = answerOf(yield* Fiber.join(writing));
        return { samples, result, requests: origin.sent().map(({ request }) => request.operation), mutations: origin.mutations(), claims: (yield* journal.claims).map(({ state, outcome }) => [state, outcome]) };
      }).pipe(Effect.provide(TestClock.layer())),
    );
    expect(seen).toEqual({
      samples: [
        [59_999, null],
        [60_000, null],
        [60_001, 60_001],
      ],
      result: "StoreLocked",
      requests: ["conversation.live", "csrf.token"],
      mutations: 0,
      claims: [["released", "not_sent"]],
    });
  });
});

describe("a running engine creates the stores of its first account", () => {
  const added = (context: Platform, account: string) =>
    Effect.gen(function* () {
      const stores = Context.get(context, DeviceStores);
      yield* stores.create(account, "g1");
      yield* stores.admit(account, "g1");
    });

  const replying = (context: Platform) =>
    Effect.map(
      dispatcherOver(
        context,
        [enrolled("a")],
        scriptedLease(() => Effect.succeed(fixtureSite().executor)).lease,
      ),
      ({ call }) => Effect.result(Effect.map(call(whoamiOn("a"), owner), ({ value }) => value)),
    );

  const asking = (context: Platform) => Effect.map(replying(context), (reply) => Effect.map(reply, answerOf));

  const answered = (fixture: Fixture) => built(fixture, (context) => Effect.flatten(asking(context)));

  const refusedTag = <A>(work: Effect.Effect<A, { readonly _tag: string }>) => Effect.map(Effect.result(work), (result) => (Result.isFailure(result) ? result.failure._tag : "done"));

  const everyKey = ["journal/fence", "journal/dispatch", "journal/settings", "mirror/a"];

  test("S14: the account answers in the run that creates its stores, keeps its rows, and answers after a restart without a new key", async () => {
    const root = installation();
    const first = platformAt(root);
    const running = await built(beforeAnyAccount(first), (context) =>
      Effect.gen(function* () {
        const ask = yield* asking(context);
        const before = { mirror: mirrorIn(context)._tag, journal: (yield* statusOf(context)).readiness, answer: yield* ask };
        yield* added(context, "a");
        const { handles } = started(mirrorIn(context));
        yield* handles.borrow("a", ({ mirror }) => mirror.put(cacheRow("kept", "kept zebra", 0)));
        const now = Date.now();
        const answers = Context.get(context, MirrorAnswers);
        yield* answers.update("a", "message", "filled", filled({ digest: "d", body: "X", readAt: now, end: now, epoch: 0, maxAgeMs: 60_000, scope: "message", text: "X", attribution: { author: null } }));
        return { before, after: { mirror: mirrorIn(context)._tag, journal: (yield* statusOf(context)).readiness, answer: yield* ask }, filled: Option.isSome(yield* answers.get("a", "message", "filled")) };
      }),
    );
    const second = platformAt(root);
    const restarted = await answered(second);
    expect({ running, restarted, keys: [first.createdKeys(), second.createdKeys()], kept: storeRows(root, "a", "SELECT body FROM entity WHERE id = 'kept'") }).toEqual({
      running: { before: { mirror: "Absent", journal: "absent", answer: "StoreLocked" }, after: { mirror: "Started", journal: "ready", answer: { id: "a" } }, filled: true },
      restarted: { id: "a" },
      keys: [everyKey, []],
      kept: [["kept zebra"]],
    });
  });

  const connected = (context: Platform) =>
    Effect.gen(function* () {
      const stores = Context.get(context, DeviceStores);
      yield* stores.create("a", "g1");
      yield* stores.connect("a", "g1");
      yield* started(mirrorIn(context)).handles.borrow("a", () => Effect.void);
    });

  const generationOf = (root: string) => storeRows(root, "a", "SELECT generation FROM change_log")[0]?.[0];

  const failingFence = (root: string, state: { fails: boolean }) =>
    platformAt(root, {
      executed: (file, statement) => {
        if (state.fails && file === mirrorLayout(root).fence && statement.startsWith("UPDATE lifetime SET state = 'fenced'")) throw new Error("The fixture carrier refuses the fence write.");
      },
    });

  const lostFile = (root: string) => {
    const file = mirrorLayout(root).fileOf("a", "g1");
    for (const name of [file, `${file}-wal`, `${file}-shm`]) rmSync(name, { force: true });
  };

  test("S31: the first connection of an account makes its store and leaves the account open with the epoch 1", async () => {
    const root = installation();
    const lifetimes = await built(beforeAnyAccount(platformAt(root)), (context) =>
      Effect.gen(function* () {
        const stores = Context.get(context, DeviceStores);
        yield* stores.create("a", "g1");
        const { fence } = started(mirrorIn(context));
        const created = yield* fence.lifetimes;
        yield* connected(context);
        return { created, connected: yield* fence.lifetimes };
      }),
    );
    expect({ ...lifetimes, generation: generationOf(root) }).toEqual({ created: [], connected: [{ account: "a", generation: "g1", epoch: 1, state: "open" }], generation: 1 });
  });

  for (const fails of [false, true]) {
    test(`S32: a store that a new connection makes after a disconnect${fails ? " whose fence write failed" : ""} and a lost file begins a log with a higher generation`, async () => {
      const root = installation();
      await built(beforeAnyAccount(platformAt(root)), connected);
      const before = generationOf(root);
      const state = { fails };
      const disconnected = await built(failingFence(root, state), (context) =>
        Effect.gen(function* () {
          const exit = yield* Effect.exit(Context.get(context, DeviceStores).retire("a"));
          state.fails = false;
          lostFile(root);
          yield* connected(context);
          return Exit.isSuccess(exit);
        }),
      );
      expect({ before, disconnected, after: generationOf(root) }).toEqual({ before: 1, disconnected: !fails, after: 2 });
    });
  }

  test("S33: a new connection whose fence write fails makes no store in the place of a lost one, and the next one makes it with a higher generation", async () => {
    const root = installation();
    await built(beforeAnyAccount(platformAt(root)), connected);
    lostFile(root);
    const state = { fails: true };
    const seen = await built(failingFence(root, state), (context) =>
      Effect.gen(function* () {
        const refused = yield* refusedTag(Context.get(context, DeviceStores).create("a", "g1"));
        const made = existsSync(mirrorLayout(root).fileOf("a", "g1"));
        state.fails = false;
        yield* connected(context);
        return { refused, made };
      }),
    );
    expect({ ...seen, after: generationOf(root) }).toEqual({ refused: "StoreLocked", made: false, after: 2 });
  });

  for (const point of ["commit", "close"] as const) {
    test(`S15: a kill at the ${point === "commit" ? "first commit" : "last close"} of a new store leaves no part of it, and the next run creates the rest`, async () => {
      const seen = await Promise.all(
        ["fence", "journal", "settings", "mirror"].map(async (store) => {
          const root = installation();
          const spawned = Bun.spawn([process.execPath, path.join(import.meta.dir, "mirror-start-child.ts"), root, "connect", "a", `${store}-${point}`], { stdout: "pipe", stderr: "pipe" });
          const [stdout] = await Promise.all([new Response(spawned.stdout).text(), spawned.exited]);
          const files = { fence: mirrorLayout(root).fence, journal: journalFile(root), settings: settingsFile(root), mirror: mirrorLayout(root).fileOf("a", "g1") };
          const made = Object.entries(files).flatMap(([name, file]) => (existsSync(file) ? [name] : []));
          const next = await built(beforeAnyAccount(platformAt(root)), (context) => Effect.andThen(added(context, "a"), Effect.flatten(asking(context))));
          const left = readdirSync(root, { recursive: true, encoding: "utf8" }).filter((file) => file.includes(".partial"));
          return { store, stopped: stdout.trim().split("\n").at(-1), made, next, left };
        }),
      );
      const stopped = (store: string) => `killed-after-${store}-${point}`;
      expect(seen).toEqual([
        { store: "fence", stopped: stopped("fence"), made: [], next: { id: "a" }, left: [] },
        { store: "journal", stopped: stopped("journal"), made: ["fence"], next: { id: "a" }, left: [] },
        { store: "settings", stopped: stopped("settings"), made: ["fence", "journal"], next: { id: "a" }, left: [] },
        { store: "mirror", stopped: stopped("mirror"), made: ["fence", "journal", "settings"], next: { id: "a" }, left: [] },
      ]);
    }, 60_000);
  }

  test("S16: a key service that is locked at the start opens the stores in the same run after it is unlocked", async () => {
    const root = installation();
    await seedAccounts(root, ["a"]);
    await built(platformAt(root), () => Effect.void);
    let lockedNow = true;
    const fixture = platformAt(root, { unavailable: () => lockedNow });
    const seen = await built(fixture, (context) =>
      Effect.gen(function* () {
        const ask = yield* asking(context);
        const { ensure } = Context.get(context, DeviceStores);
        const whileLocked = { ensure: yield* refusedTag(ensure), answer: yield* ask };
        lockedNow = false;
        return { whileLocked, unlocked: { ensure: yield* refusedTag(ensure), answer: yield* ask } };
      }),
    );
    expect({ ...seen, keys: fixture.createdKeys() }).toEqual({ whileLocked: { ensure: "StoreLocked", answer: "StoreLocked" }, unlocked: { ensure: "done", answer: { id: "a" } }, keys: [] });
  });

  test("S17: two requests at once create each store and each key once", async () => {
    const root = installation();
    const fixture = platformAt(root, { journalLookup: Effect.sleep("20 millis") });
    const seen = await built(beforeAnyAccount(fixture), (context) =>
      Effect.gen(function* () {
        const both = yield* Effect.all([refusedTag(added(context, "a")), refusedTag(added(context, "a"))], { concurrency: "unbounded" });
        return { both, answer: yield* Effect.flatten(asking(context)) };
      }),
    );
    expect({ ...seen, keys: fixture.createdKeys() }).toEqual({ both: ["done", "done"], answer: { id: "a" }, keys: everyKey });
  });

  test("S18: a first account under a locked key service creates no file and no key", async () => {
    const root = installation();
    const fixture = platformAt(root, { unavailable: () => true });
    const seen = await built(beforeAnyAccount(fixture), (context) => refusedTag(added(context, "a")));
    expect({ seen, opens: fixture.opens(), keys: fixture.createdKeys(), files: readdirSync(root) }).toEqual({ seen: "StoreLocked", opens: 0, keys: [], files: [] });
  });

  test("S19: a volume that fills while a store is created is named, leaves no part of the store, and the next request creates it", async () => {
    const root = installation();
    let full = true;
    let creating: Connection | undefined;
    const fixture = platformAt(root, {
      afterOpen: (file, connection) => {
        if (file.startsWith(journalFile(root))) creating = connection;
      },
      executed: (file, statement) => {
        if (!full || creating === undefined || !file.startsWith(journalFile(root)) || !statement.startsWith("CREATE TABLE ownmcp_store")) return;
        pragma(creating, "ROLLBACK");
        throw Object.assign(new Error("database or disk is full"), { code: 13, osErrno: process.platform === "win32" ? 112 : 28 });
      },
    });
    const seen = await built(beforeAnyAccount(fixture), (context) =>
      Effect.gen(function* () {
        const { ensure } = Context.get(context, DeviceStores);
        const refused = yield* Effect.flip(ensure);
        const left = readdirSync(path.dirname(journalFile(root)));
        full = false;
        yield* added(context, "a");
        return { refused, left, answer: yield* Effect.flatten(asking(context)) };
      }),
    );
    expect(seen).toEqual({ refused: { _tag: "StorageFull", store: "the device journal", limit: "volume" }, left: [], answer: { id: "a" } });
  });

  test("S24: a second request leaves a send that waits for its turn as it is", async () => {
    const root = installation();
    const seen = await built(beforeAnyAccount(platformAt(root)), (context) =>
      Effect.gen(function* () {
        yield* added(context, "a");
        const device = Context.get(context, DeviceJournal);
        const id = yield* device.use((journal) => claimed(journal, "i-1"));
        const state = device.use((journal) => Effect.map(journal.attemptInScope(scope, id), Option.map(({ attempt }) => attempt.state)));
        const before = yield* state;
        yield* Context.get(context, DeviceStores).ensure;
        return { kept: Option.isSome(before), same: Option.getOrUndefined(before) === Option.getOrUndefined(yield* state) };
      }),
    );
    expect(seen).toEqual({ kept: true, same: true });
  });

  test("S25: a request that fails after it opened a store closes that store, and the next one opens it", async () => {
    const root = installation();
    await seedAccounts(root, ["a"]);
    await built(platformAt(root), () => Effect.void);
    const isOpen = (connection: Connection) => {
      try {
        pragma(connection, "PRAGMA user_version");
        return true;
      } catch {
        return false;
      }
    };
    const outcomes = await Promise.all(
      [mirrorLayout(root).fence, journalFile(root)].map((broken) => {
        const connections: Array<Connection> = [];
        let fails = true;
        const fixture = platformAt(root, {
          afterOpen: (file, connection) => {
            if (file === broken) connections.push(connection);
          },
          executed: (file) => {
            if (fails && file === broken) throw new Error("The fixture carrier refuses this store.");
          },
        });
        return built(fixture, (context) =>
          Effect.gen(function* () {
            const { ensure } = Context.get(context, DeviceStores);
            const refused = yield* refusedTag(ensure);
            const open = connections.filter(isOpen).length;
            fails = false;
            return { refused: refused !== "done", tries: connections.length, open, next: yield* refusedTag(ensure) };
          }),
        );
      }),
    );
    expect(outcomes).toEqual(Array.from({ length: 2 }, () => ({ refused: true, tries: 2, open: 0, next: "done" })));
  });

  const lockable = async (root: string, options: Parameters<typeof platformAt>[1] = {}, beforeLookup: (ref: CredentialRef) => Promise<void> = async () => undefined) => {
    await seedAccounts(root, ["a"]);
    await built(platformAt(root), () => Effect.void);
    const service = { locked: true, asked: 0 };
    const keys = fileCredentials(root);
    const fixture = platformAt(root, {
      ...options,
      unavailable: () => service.locked,
      cause: "ItemLocked",
      credentials: {
        ...keys,
        lookup: (ref) => Effect.andThen(Effect.promise(() => beforeLookup(ref)), keys.lookup(ref)),
        keyring: Effect.delay(Effect.sync(() => (service.asked++, service.locked ? unavailable("ItemLocked") : ready)), "20 millis"),
      },
    });
    return { service, fixture };
  };

  test("S20: an account answers the next call after its key service is unlocked, and a look at its state alone opens nothing", async () => {
    const { service, fixture } = await lockable(installation());
    const seen = await built(fixture, (context) =>
      Effect.gen(function* () {
        const ask = yield* asking(context);
        const whileLocked = yield* ask;
        service.locked = false;
        const looked = { mirror: mirrorIn(context)._tag, journal: (yield* statusOf(context)).readiness, opens: fixture.opens(), asked: service.asked };
        return { whileLocked, looked, unlocked: yield* ask };
      }),
    );
    expect({ ...seen, keys: fixture.createdKeys() }).toEqual({ whileLocked: "StoreLocked", looked: { mirror: "Unavailable", journal: "locked", opens: 0, asked: 1 }, unlocked: { id: "a" }, keys: [] });
  });

  for (const store of ["dispatch", "settings"])
    test(`S21: an account whose ${store} key alone was locked at the start answers the next call after it is unlocked`, async () => {
      const root = installation();
      await seedAccounts(root, ["a"]);
      await built(platformAt(root), () => Effect.void);
      let keyLocked = true;
      const seen = await built(platformAt(root, { unavailable: (ref) => keyLocked && ref.account === store }), (context) =>
        Effect.gen(function* () {
          const ask = yield* asking(context);
          const whileLocked = { mirror: mirrorIn(context)._tag, answer: yield* ask };
          keyLocked = false;
          return { whileLocked, unlocked: yield* ask };
        }),
      );
      expect(seen).toEqual({ whileLocked: { mirror: "Started", answer: "StoreLocked" }, unlocked: { id: "a" } });
    });

  test("S22: ten calls at once on a locked key service ask it once and read no key", async () => {
    const { service, fixture } = await lockable(installation());
    const seen = await built(fixture, (context) =>
      Effect.gen(function* () {
        const ask = yield* asking(context);
        const lookups = fixture.keyLookups();
        const replies = yield* Effect.all(Array.from({ length: 10 }, () => ask), { concurrency: "unbounded" });
        return { replies: [...new Set(replies)], lookups: fixture.keyLookups() - lookups };
      }),
    );
    expect({ ...seen, asked: service.asked }).toEqual({ replies: ["StoreLocked"], lookups: 0, asked: 1 });
  });

  const closedFor: Readonly<Record<string, { readonly lost?: string; readonly options?: Parameters<typeof platformAt>[1] }>> = {
    "the fence key is gone": { lost: "fence" },
    "the journal key is gone": { lost: "dispatch" },
    "the Unicode library is missing": { options: { unicode: unicodeMissing } },
  };

  for (const [why, { lost, options }] of Object.entries(closedFor))
    test(`S23: a call while ${why} asks for no key`, async () => {
      const root = installation();
      const { service, fixture } = await lockable(root, options);
      service.locked = false;
      if (lost !== undefined) rmSync(keyFile(root, { purpose: "journal", account: lost, generation: "0" }));
      const seen = await built(fixture, (context) =>
        Effect.gen(function* () {
          const [lookups, asked] = [fixture.keyLookups(), service.asked];
          return { answer: yield* Effect.flatten(replying(context)), lookups: fixture.keyLookups() - lookups, asked: service.asked - asked };
        }),
      );
      expect({ ...seen, keys: fixture.createdKeys() }).toEqual({ answer: Result.fail(lost === undefined ? { _tag: "StoreLocked" } : { _tag: "StoreRefused", reason: "key_missing" }), lookups: 0, asked: 0, keys: [] });
    });

  test("S26: a call that arrives while another one opens the stores waits for them", async () => {
    const reached = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const { service, fixture } = await lockable(installation(), {}, async (ref) => {
      if (service.locked || ref.account !== "settings") return;
      reached.resolve();
      await release.promise;
    });
    const seen = await built(fixture, (context) =>
      Effect.gen(function* () {
        const ask = yield* asking(context);
        service.locked = false;
        const first = yield* Effect.forkChild(ask);
        yield* Effect.promise(() => reached.promise);
        const journal = (yield* statusOf(context)).readiness;
        const second = yield* Effect.forkChild(ask);
        yield* Effect.sleep("50 millis");
        release.resolve();
        return { journal, answers: [yield* Fiber.join(first), yield* Fiber.join(second)] };
      }),
    );
    expect(seen).toEqual({ journal: "ready", answers: [{ id: "a" }, { id: "a" }] });
  });

  test("S27: a call after the unlock answers although the system clock went back since the last try", async () => {
    const { service, fixture } = await lockable(installation());
    const { clock, at } = shifted();
    const seen = await built(fixture, (context) =>
      Effect.gen(function* () {
        const ask = Effect.provideService(yield* asking(context), Clock.Clock, clock);
        const before = yield* ask;
        at(new Date(Date.now() - 3_600_000).toISOString());
        service.locked = false;
        return { before, after: yield* ask };
      }),
    );
    expect(seen).toEqual({ before: "StoreLocked", after: { id: "a" } });
  });

  const calls: Readonly<Record<string, readonly [name: string, input: object]>> = {
    "a tool call": ["tool call", { tool: "whoami", account: "a", input: {} }],
    "a look at the settings": ["schedule show", { account: "a" }],
    "a look at the attempts": ["attempt list", { tool: "send_message", account: "a" }],
    "a look at the writes": ["activity writes", {}],
    "a look at the storage": ["storage show", {}],
    "a clear of the storage": ["storage reclaim", { selections: [`${"A".repeat(22)}.${"A".repeat(22)}`] }],
  };

  for (const [name, [action, input]] of Object.entries(calls))
    test(`S28: ${name} says that the keyring is locked, and works after the unlock without a restart`, async () => {
      const { service, fixture } = await lockable(installation());
      const target = testEndpoint(installation());
      const { lease } = scriptedLease(() => Effect.succeed(fixtureSite().executor));
      const daemon = runDaemon(fixture.place, target, undefined, enrolmentOf(sourceWith([enrolled("a")]), lease));
      await daemon.announced;
      const whileLocked = await actionOver(target, action, input);
      service.locked = false;
      const unlocked = await actionOver(target, action, input);
      await daemon.stop();
      expect({ whileLocked, unlocked: Result.isSuccess(unlocked) }).toEqual({ whileLocked: Result.fail({ _tag: "StoreLocked", keyringLocked: true }), unlocked: true });
    });

  test("S30: client setup calls the store of an account locked until another call opens the stores, and itself neither asks the key service nor opens a store", async () => {
    const { service, fixture } = await lockable(installation());
    const seen = await built(fixture, (context) =>
      Effect.gen(function* () {
        const ask = yield* asking(context);
        const known = Effect.succeed([{ account: "a", integration: "site", number: 1, placement: "device", state: "active" as const }]);
        const look = showSetup.pipe(
          Effect.map(({ accounts }) => accounts?.map(({ store }) => store)),
          Effect.provideService(Installed, { known, ever: known, integrationOf: () => Option.none(), formerly: () => Option.none(), usable: () => [], withoutAccounts: () => [] }),
          Effect.provide(layerProfiles(path.join(installation(), "profiles.json")).pipe(Layer.provide(layerNoAccounts))),
          Effect.provideContext(context),
        );
        service.locked = false;
        const looked = [yield* look, yield* look];
        const untouched = { asked: service.asked, opens: fixture.opens(), mirror: mirrorIn(context)._tag };
        return { looked, untouched, answer: yield* ask, locked: (yield* look)?.includes("locked") };
      }),
    );
    expect(seen).toEqual({ looked: [["locked"], ["locked"]], untouched: { asked: 0, opens: 0, mirror: "Unavailable" }, answer: { id: "a" }, locked: false });
  });

  test("S29: a key service that is not locked but gives no key is not called locked", async () => {
    const causes = ["Denied", "PromptRequired", "ServiceAbsent", "Indeterminate"] as const;
    const replies = await Promise.all(
      causes.map(async (cause) => {
        const root = installation();
        await seedAccounts(root, ["a"]);
        await built(platformAt(root), () => Effect.void);
        return built(platformAt(root, { unavailable: () => true, cause }), (context) => Effect.flatten(replying(context)));
      }),
    );
    expect(replies).toEqual(causes.map(() => Result.fail({ _tag: "StoreLocked" })));
  });
});
