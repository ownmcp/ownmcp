import { describe, expect, test } from "bun:test";
import { existsSync, rmSync } from "node:fs";
import path from "node:path";
import { accountLayout } from "@ownmcp.dev/browser/profile";
import { RecipeVersion } from "@ownmcp.dev/format/registry";
import { keyFor, ready, unavailable } from "@ownmcp.dev/mirror/credential";
import { mirrorClass } from "@ownmcp.dev/mirror/erase";
import { mirrorMigrations } from "@ownmcp.dev/mirror/mirror";
import { open } from "@ownmcp.dev/mirror/store";
import { Duration, Effect, Layer } from "effect";
import type { SqlClient } from "effect/sql";
import { savedSession } from "../../../../fixtures/chat/bridge.ts";
import { startService } from "../../../../fixtures/chat/service.ts";
import { folderIn, saveIn } from "../../test/account-files.ts";
import { endsBefore, scratch } from "../../test/bridge/folder.ts";
import { pooled } from "../../test/bridge/pooled.ts";
import { childProgram, disconnectProgram, inFile, savedAt, twoFormats } from "../../test/bridge/saved.ts";
import { fileCredentials, keyFile, markerIn, servicesAt } from "../../test/mirror-start.ts";
import { settled } from "../../test/bridge/worker.ts";
import { integration, scriptedLease } from "../../test/platform-engine.ts";
import { connect, type Engine, engineAt, inFenceFile, markerBody, type Seams } from "../../test/saved-accounts.ts";
import { browserClass, captureClass } from "../account-erasers.ts";
import { stores } from "../daemon.ts";
import { AccountLease } from "../dispatch.ts";
import { mirrorLayout } from "../mirror-layout.ts";
import { savedKeeper } from "./session-store.ts";
import { bridgeStops } from "./stops.ts";

const generation = "g1";

const signedIn = (root: string, account: string) => inFile(root, account, (sql) => sql`INSERT INTO bridge_session (kind, name, value) VALUES ('format', '', 2), ('site', '', ''), ('key', 'token', x'01')`);

const rowsIn = (root: string, account: string) => inFile(root, account, (sql) => Effect.map(sql<{ readonly kind: string }>`SELECT kind FROM bridge_session`, (rows) => rows.length));

const messageIn = (root: string, account: string) => Effect.runPromise(markerIn(root, account, generation).pipe(Effect.provide(servicesAt(root))));

const bridges = bridgeStops([{ id: integration, version: RecipeVersion.make("1.0.0") }]);

const disconnected = async (label: string, seams: Seams = {}) => {
  const root = scratch(label);
  const engine = await engineAt(root, { bridges, retry: Duration.millis(20), ...seams });
  endsBefore(root, engine.close);
  const account = await connect(root, engine, "alice");
  await engine.disconnect(account);
  await signedIn(root, account);
  return { root, engine, account };
};

const stateIn = async (engine: Engine, account: string) => (await engine.known()).find((row) => row.account === account)?.held?._tag;

const until = async (over: () => Promise<boolean>) => {
  for (const deadline = Date.now() + 10_000; Date.now() < deadline && !(await over()); ) await Bun.sleep(20);
  return over();
};

describe("the deletion of the sign-in of an account of a bridge", () => {
  test("alone leaves its messages, which the class of the messages then takes with their file", async () => {
    const { root, engine, account } = await disconnected("session-erase");
    const first = await engine.erase(account, [browserClass]);
    const between = { rows: await rowsIn(root, account), message: await messageIn(root, account) };
    const second = await engine.erase(account, [mirrorClass]);
    expect({ first, between, second, file: existsSync(mirrorLayout(root).fileOf(account, generation)) }).toEqual({
      first: { _tag: "Done", state: "disconnected", classes: [{ name: "browser", result: "erased" }, { name: "mirror", result: "retained" }] },
      between: { rows: 0, message: markerBody(account) },
      second: { _tag: "Done", state: "erased", classes: [{ name: "mirror", result: "erased" }] },
      file: false,
    });
  }, 30_000);

  test("goes with its messages and leaves its saved files, and no class of the answer names the session", async () => {
    const { root, engine, account } = await disconnected("session-files");
    await engine.close();
    await saveIn(root, account, { "photo.png": "a picture" });
    const again = await engineAt(root, { bridges });
    endsBefore(root, again.close);
    await signedIn(root, account);
    const answer = await again.erase(account, [mirrorClass, browserClass]);
    expect({ answer, photo: existsSync(path.join(folderIn(root, account), "photo.png")), store: existsSync(mirrorLayout(root).fileOf(account, generation)) }).toEqual({
      answer: {
        _tag: "Done",
        state: "disconnected",
        classes: [
          { name: "mirror", result: "erased" },
          { name: "browser", result: "erased" },
          { name: "file", result: "retained", folder: folderIn(root, account), files: 1, others: "none" },
        ],
      },
      photo: true,
      store: false,
    });
  }, 30_000);

  test("alone keeps its saved files, and no class of the answer names the session", async () => {
    const { root, engine, account } = await disconnected("session-files-alone");
    await engine.close();
    await saveIn(root, account, { "photo.png": "a picture" });
    const again = await engineAt(root, { bridges });
    endsBefore(root, again.close);
    await signedIn(root, account);
    const answer = await again.erase(account, [browserClass]);
    expect({ answer, rows: await rowsIn(root, account) }).toEqual({
      answer: {
        _tag: "Done",
        state: "disconnected",
        classes: [
          { name: "browser", result: "erased" },
          { name: "mirror", result: "retained" },
          { name: "file", result: "retained", folder: folderIn(root, account), files: 1, others: "none" },
        ],
      },
      rows: 0,
    });
  }, 30_000);

  test("is named as open while its session is left, also without a browser folder", async () => {
    const { root, engine, account } = await disconnected("session-left");
    rmSync(accountLayout(root, account).root, { recursive: true });
    const answer = await engine.erase(account, [captureClass]);
    expect({ answer, rows: await rowsIn(root, account) }).toEqual({
      answer: { _tag: "Done", state: "disconnected", classes: [{ name: "capture", result: "erased" }, { name: "mirror", result: "retained" }, { name: "browser", result: "retained" }] },
      rows: 3,
    });
  }, 30_000);

  test("after the messages, their file and their key are gone is erased", async () => {
    const { engine, account } = await disconnected("session-after-mirror");
    const first = await engine.erase(account, [mirrorClass]);
    const second = await engine.erase(account, [browserClass]);
    expect({ first, second }).toEqual({
      first: { _tag: "Done", state: "disconnected", classes: [{ name: "mirror", result: "erased" }, { name: "browser", result: "retained" }] },
      second: { _tag: "Done", state: "erased", classes: [{ name: "browser", result: "erased" }] },
    });
  }, 30_000);

  test("in a file whose key is gone is erased", async () => {
    const { root, engine, account } = await disconnected("session-no-key");
    rmSync(keyFile(root, { purpose: "mirror", account, generation }));
    const answer = await engine.erase(account, [browserClass]);
    expect({ answer, file: existsSync(mirrorLayout(root).fileOf(account, generation)) }).toEqual({
      answer: { _tag: "Done", state: "disconnected", classes: [{ name: "browser", result: "erased" }, { name: "mirror", result: "retained" }] },
      file: true,
    });
  }, 30_000);

  test("is held as locked behind a locked key store, and done once it is unlocked", async () => {
    let isLocked = false;
    const root = scratch("session-locked");
    const credentials = fileCredentials(root);
    const locked = unavailable("ItemLocked");
    const engine = await engineAt(root, {
      bridges,
      retry: Duration.millis(20),
      fixture: { credentials: { ...credentials, lookup: (ref) => Effect.suspend(() => (isLocked ? Effect.succeed(locked) : credentials.lookup(ref))), keyring: Effect.sync(() => (isLocked ? locked : ready)) } },
    });
    endsBefore(root, engine.close);
    const account = await connect(root, engine, "alice");
    await engine.disconnect(account);
    await signedIn(root, account);
    isLocked = true;
    const answer = await engine.erase(account, [browserClass]);
    const during = await rowsIn(root, account);
    isLocked = false;
    const isGone = await until(async () => (await rowsIn(root, account)) === 0);
    expect({ answer, during, isGone, state: await stateIn(engine, account), message: await messageIn(root, account) }).toEqual({
      answer: { _tag: "Done", state: "disconnected", classes: [{ name: "browser", result: "held", cause: "locked" }, { name: "mirror", result: "retained" }] },
      during: 3,
      isGone: true,
      state: "Disconnected",
      message: markerBody(account),
    });
  }, 30_000);

  test("that a failed disconnect left open is held under the class browser alone", async () => {
    let isLocked = false;
    const root = scratch("session-left-open");
    const credentials = fileCredentials(root);
    const locked = unavailable("ItemLocked");
    const engine = await engineAt(root, {
      bridges,
      retry: Duration.minutes(5),
      fixture: { credentials: { ...credentials, lookup: (ref) => Effect.suspend(() => (isLocked ? Effect.succeed(locked) : credentials.lookup(ref))), keyring: Effect.sync(() => (isLocked ? locked : ready)) } },
    });
    endsBefore(root, engine.close);
    const account = await connect(root, engine, "alice");
    await signedIn(root, account);
    isLocked = true;
    const left = await engine.disconnect(account).then(
      () => "ended",
      () => "failed",
    );
    const answer = await engine.erase(account, [browserClass]);
    expect({ left, answer, rows: await rowsIn(root, account) }).toEqual({
      left: "failed",
      answer: { _tag: "Done", state: "disconnected", classes: [{ name: "browser", result: "held", cause: "locked" }, { name: "mirror", result: "retained" }] },
      rows: 3,
    });
  }, 30_000);

  test("is held while a reader still sees it", async () => {
    const { root, engine, account } = await disconnected("session-read");
    const answer = await inFile(root, account, (sql) =>
      Effect.gen(function* () {
        yield* sql`BEGIN`;
        yield* sql`SELECT count(*) FROM bridge_session`;
        const during = yield* Effect.promise(() => engine.erase(account, [browserClass]));
        yield* sql`COMMIT`;
        return during;
      }),
    );
    const isGone = await until(async () => (await rowsIn(root, account)) === 0);
    expect({ answer, isGone }).toMatchObject({ answer: { classes: [{ name: "browser", result: "held", cause: "inUse" }, { name: "mirror", result: "retained" }] }, isGone: true });
  }, 60_000);

  test("takes the one in a replaced store with it", async () => {
    const root = scratch("session-replaced-store");
    const saved = await savedAt(root);
    endsBefore(root, saved.close);
    const replaced = "invented-replaced";
    await Effect.runPromise(stores.created.mirror(replaced, generation)(mirrorLayout(root).fileOf(replaced, generation)).pipe(Effect.provide(servicesAt(root))));
    await signedIn(root, replaced);
    inFenceFile(root, `INSERT INTO removal (folder, account, store, generation) VALUES ('invented-folder', 'a', '${replaced}', '${generation}')`);
    const { erase } = await saved.deletions();
    await saved.run(erase("a", [browserClass]));
    expect(await rowsIn(root, replaced)).toBe(0);
  }, 30_000);

  test("that a kill cut short is done at the next start", async () => {
    const root = scratch("session-erase-kill");
    const first = await savedAt(root);
    await first.plant("a", { format: 2, keys: { token: "old" } });
    await first.say("a");
    await first.close();
    const child = Bun.spawn([process.execPath, "--no-install", childProgram, root, "erase", "before"], { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    const [output, errors] = await Promise.all([child.stdout.text(), child.stderr.text(), child.exited]);
    const between = await rowsIn(root, "a");
    const next = await savedAt(root);
    endsBefore(root, next.close);
    const { finish } = await next.deletions();
    await next.run(finish("a"));
    expect({ output, errors, between, rows: await rowsIn(root, "a"), message: await messageIn(root, "a") }).toEqual({ output: "", errors: "", between: 4, rows: 0, message: markerBody("a") });
  }, 60_000);
});

type Leaving = Pick<AccountLease["Service"], "rest" | "retire">;

const started = async (root: string, leaving: Partial<Leaving> = {}, seams: Seams = {}) => {
  const { lease } = scriptedLease(() => Effect.die(new Error("No account of this test calls its site.")));
  const engine = await engineAt(root, { bridges, retry: Duration.millis(20), lease: Layer.succeed(AccountLease)({ ...lease, ...leaving }), ...seams });
  endsBefore(root, engine.close);
  return engine;
};

const handlesOf = async (engine: Engine) => {
  const state = await engine.mirror();
  if (state._tag !== "Started") throw new Error(`The mirror is ${state._tag}.`);
  return state.handles;
};

describe("a disconnect of an account of a bridge", () => {
  test("deletes its session once its worker has ended, sends nothing to the service, and leaves the other account alone", async () => {
    const root = scratch("session-disconnect");
    let retire: Leaving["retire"] = () => Effect.void;
    const engine = await started(root, { retire: (account) => retire(account) });
    const [a, b] = [await connect(root, engine, "alice"), await connect(root, engine, "bob")];
    const { borrow } = await handlesOf(engine);
    const keeper = savedKeeper({ borrow, account: a, folder: a, formats: twoFormats });
    await engine.run(keeper.save({ set: savedSession({ token: "token-1", person: "person-1" }), remove: [] }, () => true));
    await signedIn(root, b);
    const seen = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const service = yield* startService({ token: "token-1" });
          const { pool, use, pids } = yield* Effect.promise(() => pooled({}, (plan) => ({ ...plan, keeper }), { bridge: "chat", service: new URL(service.reach(new URL("https://chat.invented.example/"))).host }));
          retire = pool.retire;
          yield* use(a, () => Effect.void);
          yield* Effect.promise(() => settled(() => service.open() === 1));
          const before = { rows: yield* Effect.promise(() => rowsIn(root, a)), calls: service.calls(), open: service.open() };
          yield* Effect.promise(() => engine.disconnect(a));
          const left = yield* Effect.promise(() => rowsIn(root, a));
          const isClosed = yield* Effect.promise(() => settled(() => service.open() === 0));
          yield* Effect.promise(() => engine.close());
          const next = yield* Effect.promise(() => started(root));
          return { before: { rows: before.rows, open: before.open }, left, starts: pids().length, isClosed, requests: service.calls() - before.calls, rows: yield* Effect.promise(() => Promise.all([rowsIn(root, a), rowsIn(root, b)])), states: yield* Effect.promise(() => Promise.all([stateIn(next, a), stateIn(next, b)])), message: yield* Effect.promise(() => messageIn(root, a)) };
        }),
      ),
    );
    expect(seen).toEqual({ before: { rows: 4, open: 1 }, left: 0, starts: 1, isClosed: true, requests: 0, rows: [0, 3], states: ["Disconnected", "Active"], message: markerBody(a) });
  }, 60_000);

  test("whose deletion cannot be written down fails, and deletes the session within the same run", async () => {
    const root = scratch("session-unwritten");
    let isFull = false;
    const executed = (file: string, statement: string) => {
      if (!isFull || file !== mirrorLayout(root).fence || !statement.includes("INSERT INTO erasure")) return;
      isFull = false;
      throw new Error("The disk is full.");
    };
    const engine = await started(root, {}, { fixture: { executed } });
    const account = await connect(root, engine, "alice");
    await signedIn(root, account);
    isFull = true;
    const answer = await engine.run(Effect.match(engine.turns.disconnect(account), { onSuccess: () => "disconnected", onFailure: ({ _tag }) => _tag }));
    const isGone = await until(async () => (await rowsIn(root, account)) === 0);
    expect({ answer, isGone, state: await stateIn(engine, account) }).toEqual({ answer: "StoreLocked", isGone: true, state: "Disconnected" });
  }, 30_000);

  test("deletes also what its worker saved last", async () => {
    const root = scratch("session-last-save");
    const engine = await started(root, { retire: (account) => Effect.promise(() => signedIn(root, account)) });
    const account = await connect(root, engine, "alice");
    await engine.disconnect(account);
    expect({ rows: await rowsIn(root, account), state: await stateIn(engine, account) }).toEqual({ rows: 0, state: "Disconnected" });
  }, 30_000);

  test("that a kill cut short after the end of its worker deletes the session at the next start", async () => {
    const root = scratch("session-disconnect-kill");
    const first = await started(root);
    const account = await connect(root, first, "alice");
    await signedIn(root, account);
    await first.close();
    const child = Bun.spawn([process.execPath, "--no-install", disconnectProgram, root, account], { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    const [output, errors] = await Promise.all([child.stdout.text(), child.stderr.text(), child.exited]);
    const between = await rowsIn(root, account);
    const next = await started(root);
    expect({ output, errors, between, rows: await rowsIn(root, account), state: await stateIn(next, account), message: await messageIn(root, account) }).toEqual({ output: "ended\n", errors: "", between: 3, rows: 0, state: "Disconnected", message: markerBody(account) });
  }, 60_000);

  test.each(["in the same run", "at the next start"])("behind a locked key store fails, and deletes the session %s once it is unlocked", async (when) => {
    const root = scratch("session-disconnect-locked");
    let isLocked = false;
    const credentials = fileCredentials(root);
    const locked = unavailable("ItemLocked");
    const fixture = { credentials: { ...credentials, lookup: (ref: Parameters<typeof credentials.lookup>[0]) => Effect.suspend(() => (isLocked ? Effect.succeed(locked) : credentials.lookup(ref))), keyring: Effect.sync(() => (isLocked ? locked : ready)) } };
    const engine = await started(root, {}, { fixture });
    const account = await connect(root, engine, "alice");
    await signedIn(root, account);
    isLocked = true;
    const answer = await engine.run(Effect.match(engine.turns.disconnect(account), { onSuccess: () => "disconnected", onFailure: (error) => error }));
    const during = { rows: await rowsIn(root, account), state: await stateIn(engine, account) };
    if (when === "at the next start") await engine.close();
    isLocked = false;
    if (when === "at the next start") await started(root, {}, { retry: Duration.minutes(1) });
    const isGone = when === "at the next start" ? (await rowsIn(root, account)) === 0 : await until(async () => (await rowsIn(root, account)) === 0);
    expect({ answer, during, isGone }).toEqual({ answer: { _tag: "StoreLocked", keyringLocked: true }, during: { rows: 3, state: "Disconnected" }, isGone: true });
  }, 60_000);
});

test("a pause of an account of a bridge keeps its session", async () => {
  const root = scratch("session-pause");
  let rested = 0;
  const engine = await started(root, { rest: () => Effect.sync(() => void (rested += 1)) });
  const account = await connect(root, engine, "alice");
  await signedIn(root, account);
  await engine.run(engine.turns.pause(account));
  await settled(() => rested === 1);
  await Bun.sleep(200);
  expect({ rested, rows: await rowsIn(root, account), state: await stateIn(engine, account) }).toEqual({ rested: 1, rows: 3, state: "Paused" });
}, 30_000);
