import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import path from "node:path";
import { SetupFailed } from "@ownmcp.dev/browser/errors";
import { accountLayout, type ProcessTable } from "@ownmcp.dev/browser/profile";
import { ready, unavailable } from "@ownmcp.dev/mirror/credential";
import { mirrorClass } from "@ownmcp.dev/mirror/erase";
import { Duration, Effect, Layer } from "effect";
import { scratch } from "../test/harness.ts";
import { fileCredentials } from "../test/mirror-start.ts";
import { scriptedLease } from "../test/platform-engine.ts";
import { gate, until } from "../test/registered-accounts.ts";
import { connect, type Engine, engineAt, filledStoresIn, foldersIn, inFenceFile, keysIn, markerBody, prepareFor, type Seams, signedInAs, storesIn } from "../test/saved-accounts.ts";
import { browserClass } from "./account-erasers.ts";
import { AccountLease } from "./dispatch.ts";
import { mirrorLayout } from "./mirror-layout.ts";

const engines: Array<Engine> = [];

afterEach(async () => {
  for (const engine of engines.splice(0).reverse()) await engine.close();
});

const started = async (root: string, seams?: Seams) => {
  const engine = await engineAt(root, seams);
  engines.push(engine);
  return engine;
};

const stateIn = async (engine: Engine, account: string) => (await engine.known()).find((row) => row.account === account)?.held;

const shownIn = async (engine: Engine) => Object.fromEntries((await engine.run(engine.source.known)).map(({ account, state }) => [account, state]));

const personsIn = async (engine: Engine) => (await engine.rows()).identities.map(({ account }) => account);

const both = [browserClass, mirrorClass] as const;

const retry = Duration.millis(20);

const firstTryOver = () => Bun.sleep(200);

const unlisted: ProcessTable = Effect.fail(new SetupFailed({ setup: "the process table", detail: "The test lists no process." }));

describe("the deletion of the data of an account", () => {
  test("refuses a connected account, deletes the named class of a disconnected one and names the other, and leaves B alone", async () => {
    const root = scratch("data-class");
    const engine = await started(root);
    const [a, b] = [await connect(root, engine, "alice"), await connect(root, engine, "bob")];
    const early = { answer: await engine.erase(a, [mirrorClass]), state: await stateIn(engine, a), message: await engine.messageIn(a) };
    await engine.disconnect(a);
    const deleted = await engine.erase(a, [mirrorClass]);
    expect({ early, deleted, state: await stateIn(engine, a), signedIn: [signedInAs(root, a), signedInAs(root, b)], keys: keysIn(root), persons: await personsIn(engine), message: await engine.messageIn(b) }).toEqual({
      early: { answer: { _tag: "Refused", reason: "connected" }, state: { _tag: "Active", connection: 1, signedOut: false, checkpoint: false, unauthorizedAt: undefined }, message: markerBody(a) },
      deleted: { _tag: "Done", state: "disconnected", classes: [{ name: "mirror", result: "erased" }, { name: "browser", result: "retained" }] },
      state: { _tag: "Disconnected", connection: 3 },
      signedIn: ["alice", "bob"],
      keys: [b],
      persons: [a, b].toSorted(),
      message: markerBody(b),
    });
  });

  test("waits for a disconnect that still ends the browser of the account, and deletes nothing before", async () => {
    const root = scratch("data-leaving");
    const leaving = gate();
    const { lease } = scriptedLease(() => Effect.die(new Error("No account of this test calls its site.")));
    const engine = await started(root, { lease: Layer.succeed(AccountLease)({ ...lease, retire: () => leaving.wait }) });
    const account = await connect(root, engine, "alice");
    const disconnecting = engine.disconnect(account);
    await leaving.reached;
    let over = false;
    const deleting = engine.erase(account, both).finally(() => (over = true));
    await Bun.sleep(300);
    const during = { over, state: (await stateIn(engine, account))?._tag, signedIn: signedInAs(root, account), stores: storesIn(root), keys: keysIn(root) };
    leaving.open();
    await disconnecting;
    const deleted = await deleting;
    expect({ during, deleted: deleted._tag === "Done" && deleted.state, left: [foldersIn(root), filledStoresIn(root), keysIn(root)] }).toEqual({
      during: { over: false, state: "Disconnected", signedIn: "alice", stores: [account], keys: [account] },
      deleted: "erased",
      left: [[], [], []],
    });
  });

  test("shows the account as deleting while all its data goes, and leaves the list with the end", async () => {
    const root = scratch("data-shown");
    const listing = gate();
    const engine = await started(root, { table: Effect.as(listing.wait, []) });
    const [a, b] = [await connect(root, engine, "alice"), await connect(root, engine, "bob")];
    await engine.disconnect(a);
    await engine.disconnect(b);
    const before = await shownIn(engine);
    const deleting = engine.erase(a, both);
    await listing.reached;
    const during = await shownIn(engine);
    listing.open();
    const { _tag } = await deleting;
    expect({ before, during, _tag, after: await shownIn(engine) }).toEqual({ before: { [a]: "disconnected", [b]: "disconnected" }, during: { [a]: "deleting", [b]: "disconnected" }, _tag: "Done", after: { [a]: "erased", [b]: "disconnected" } });
  });

  test("shows the account as disconnected while only one part of its data goes", async () => {
    const root = scratch("data-shown-part");
    const listing = gate();
    const engine = await started(root, { table: Effect.as(listing.wait, []) });
    const a = await connect(root, engine, "alice");
    await engine.disconnect(a);
    const deleting = engine.erase(a, [browserClass]);
    await listing.reached;
    const during = await shownIn(engine);
    listing.open();
    await deleting;
    expect({ during, after: await shownIn(engine) }).toEqual({ during: { [a]: "disconnected" }, after: { [a]: "disconnected" } });
  });

  test("closes the account for good with its last class: its person is forgotten, a repeated deletion is refused, and the same person gets a new account", async () => {
    const root = scratch("data-last");
    const engine = await started(root);
    const [a, b] = [await connect(root, engine, "alice"), await connect(root, engine, "bob")];
    await engine.disconnect(a);
    const deleted = await engine.erase(a, both);
    const after = { state: await stateIn(engine, a), folders: foldersIn(root), persons: await personsIn(engine), again: await engine.erase(a, [browserClass]), confirmed: await engine.run(engine.saved.confirm(a, 3, "several")) };
    const back = await connect(root, engine, "alice");
    const numbers = Object.fromEntries((await engine.known()).map(({ account, number }) => [account, number]));
    expect({ deleted, after, back: back !== a, numbers, messages: [await engine.messageIn(b), await engine.messageIn(back)] }).toEqual({
      deleted: { _tag: "Done", state: "erased", classes: [{ name: "browser", result: "erased" }, { name: "mirror", result: "erased" }] },
      after: { state: { _tag: "Erased", connection: 3 }, folders: [b], persons: [b], again: { _tag: "Refused", reason: "erased" }, confirmed: { _tag: "Refused", reason: "erased" } },
      back: true,
      numbers: { [a]: 1, [b]: 2, [back]: 3 },
      messages: [markerBody(b), markerBody(back)],
    });
  });

  test("an account with nothing left but a browser folder in use is deleting: its content is gone at once, its person gets a new account, and it stays so after a start until the folder can go", async () => {
    const root = scratch("data-held");
    let listed = false;
    const seams = { table: Effect.suspend(() => (listed ? Effect.succeed([]) : unlisted)), retry };
    const engine = await started(root, seams);
    const a = await connect(root, engine, "alice");
    await engine.disconnect(a);
    const deleted = await engine.erase(a, both);
    const back = await connect(root, engine, "alice");
    const between = { folder: signedInAs(root, a), keys: keysIn(root), state: await stateIn(engine, a), persons: await personsIn(engine), again: await engine.run(engine.registry.connect(a, 3, "several")) };
    await engine.close();
    const next = await started(root, seams);
    const after = { state: await stateIn(next, a), persons: await personsIn(next), folder: signedInAs(root, a) };
    listed = true;
    const gone = await until(async () => (await stateIn(next, a))?._tag === "Erased");
    expect({ deleted, between, after, gone, folders: foldersIn(root), persons: await personsIn(next), pending: await next.inFence((fence) => fence.pending), message: await next.messageIn(back) }).toEqual({
      deleted: { _tag: "Done", state: "deleting", classes: [{ name: "browser", result: "held", cause: "fileError" }, { name: "mirror", result: "erased" }] },
      between: { folder: "alice", keys: [back], state: { _tag: "Deleting", connection: 3 }, persons: [back], again: { _tag: "Void", reason: "erased" } },
      after: { state: { _tag: "Deleting", connection: 3 }, persons: [back], folder: "alice" },
      gone: true,
      folders: [back],
      persons: [back],
      pending: [],
      message: markerBody(back),
    });
  });

  test("a locked key service is asked for its state alone, however often the deletion is tried, and the account is gone in the same run once it is unlocked", async () => {
    const root = scratch("data-locked");
    const credentials = fileCredentials(root);
    let locked = false;
    let rounds = 0;
    const touched: Array<string> = [];
    const noted = <A>(name: string, work: Effect.Effect<A>) =>
      Effect.suspend(() => {
        if (locked) touched.push(name);
        return work;
      });
    const engine = await started(root, {
      retry,
      fixture: {
        credentials: {
          lookup: (ref) => noted("lookup", credentials.lookup(ref)),
          create: (ref, key) => noted("create", credentials.create(ref, key)),
          remove: (ref) => noted("remove", credentials.remove(ref)),
          keyring: Effect.sync(() => {
            if (!locked) return ready;
            rounds += 1;
            return unavailable("DefaultLocked");
          }),
        },
      },
    });
    const a = await connect(root, engine, "alice");
    await engine.disconnect(a);
    await firstTryOver();
    locked = true;
    const deleted = await engine.erase(a, both);
    const early = rounds;
    const tried = await until(async () => rounds >= early + 3);
    const between = { tried, touched: [...touched], state: await stateIn(engine, a), files: existsSync(mirrorLayout(root).fileOf(a, "g1")), folders: foldersIn(root), keys: keysIn(root), persons: await personsIn(engine) };
    locked = false;
    const gone = await until(async () => (await stateIn(engine, a))?._tag === "Erased");
    expect({ deleted, between, gone, keys: keysIn(root), pending: await engine.inFence((fence) => fence.pending) }).toEqual({
      deleted: { _tag: "Done", state: "deleting", classes: [{ name: "browser", result: "erased" }, { name: "mirror", result: "held", cause: "locked" }] },
      between: { tried: true, touched: [], state: { _tag: "Deleting", connection: 3 }, files: false, folders: [], keys: [a], persons: [] },
      gone: true,
      keys: [],
      pending: [],
    });
  });

  test("a held class beside one that was not named leaves the account disconnected, takes no sign-in of its person, and lets it come back once the class is gone", async () => {
    const root = scratch("data-partial");
    const credentials = fileCredentials(root);
    let locked = false;
    const engine = await started(root, { retry, fixture: { credentials: { ...credentials, keyring: Effect.sync(() => (locked ? unavailable("DefaultLocked") : ready)) } } });
    const a = await connect(root, engine, "alice");
    await engine.disconnect(a);
    locked = true;
    const deleted = await engine.erase(a, [mirrorClass]);
    const prepared = await prepareFor(root, engine, "alice");
    const refused = await engine.publish(prepared, "alice").catch(() => "refused");
    const between = { state: await stateIn(engine, a), persons: await personsIn(engine) };
    locked = false;
    await until(async () => (await engine.inFence((fence) => fence.pending)).length === 0);
    expect({ deleted, refused, between, back: await engine.publish(prepared, "alice"), signedIn: signedInAs(root, prepared.folder) }).toEqual({
      deleted: { _tag: "Done", state: "disconnected", classes: [{ name: "mirror", result: "held", cause: "locked" }, { name: "browser", result: "retained" }] },
      refused: "refused",
      between: { state: { _tag: "Disconnected", connection: 3 }, persons: [a] },
      back: { _tag: "Connected", account: a, connection: 4 },
      signedIn: "alice",
    });
  });

  test("an engine that stops after the last deletion and before the end of the account ends it at its next start, and keeps a disconnected account whose data is whole", async () => {
    const root = scratch("data-cut");
    const cut = await started(root, { registry: (held) => ({ ...held, apply: (account, event) => (event._tag === "Erase" ? Effect.die(new Error("The process is gone.")) : held.apply(account, event)) }) });
    const [a, b] = [await connect(root, cut, "alice"), await connect(root, cut, "bob")];
    await cut.disconnect(a);
    await cut.disconnect(b);
    await cut.erase(a, both).catch(() => undefined);
    const before = await stateIn(cut, a);
    await cut.close();
    const next = await started(root);
    expect({ before, after: [await stateIn(next, a), await stateIn(next, b)], persons: await personsIn(next), folders: foldersIn(root) }).toEqual({
      before: { _tag: "Disconnected", connection: 3 },
      after: [
        { _tag: "Erased", connection: 3 },
        { _tag: "Disconnected", connection: 2 },
      ],
      persons: [b],
      folders: [b],
    });
  });

  test("a key that cannot go keeps the account deleting beside its deleted files, and the next start ends both", async () => {
    const root = scratch("data-key");
    const credentials = fileCredentials(root);
    let denials = 1;
    const engine = await started(root, { fixture: { credentials: { ...credentials, remove: (ref) => (denials-- > 0 ? Effect.succeed({ _tag: "Unavailable", cause: "Denied" }) : credentials.remove(ref)) } } });
    const a = await connect(root, engine, "alice");
    await engine.disconnect(a);
    const deleted = await engine.erase(a, both);
    const between = { state: await stateIn(engine, a), files: existsSync(mirrorLayout(root).fileOf(a, "g1")), keys: keysIn(root) };
    await engine.close();
    const next = await started(root);
    expect({ deleted, between, state: await stateIn(next, a), keys: keysIn(root) }).toEqual({
      deleted: { _tag: "Done", state: "deleting", classes: [{ name: "browser", result: "erased" }, { name: "mirror", result: "held", cause: "locked" }] },
      between: { state: { _tag: "Deleting", connection: 3 }, files: false, keys: [a] },
      state: { _tag: "Erased", connection: 3 },
      keys: [],
    });
  });

  test("a key whose store could not be made keeps the account deleting when it cannot go, and goes with the account at the next start", async () => {
    const root = scratch("data-lone-key");
    const credentials = fileCredentials(root);
    let full = false;
    let locked = false;
    const engine = await started(root, {
      fixture: {
        credentials: { ...credentials, remove: (ref) => (locked ? Effect.succeed({ _tag: "Unavailable", cause: "Denied" }) : credentials.remove(ref)) },
        executed: (file) => {
          if (full && file.endsWith(".partial")) throw new Error("The disk is full.");
        },
      },
    });
    const a = await connect(root, engine, "alice");
    await engine.disconnect(a);
    await engine.erase(a, [mirrorClass]);
    full = true;
    const back = await engine.run(engine.saved.confirm(a, 3, "several")).catch(() => "refused");
    const before = { back, keys: keysIn(root), files: await engine.inFence((fence) => Effect.map(fence.lifetimes, (rows) => rows.some(({ generation }) => existsSync(mirrorLayout(root).fileOf(a, generation))))) };
    locked = true;
    const deleted = await engine.erase(a, [browserClass]);
    await engine.close();
    const next = await started(root);
    expect({ before, deleted, state: await stateIn(next, a), keys: keysIn(root) }).toEqual({
      before: { back: "refused", keys: [a], files: false },
      deleted: { _tag: "Done", state: "deleting", classes: [{ name: "browser", result: "erased" }, { name: "mirror", result: "held", cause: "locked" }] },
      state: { _tag: "Erased", connection: 4 },
      keys: [],
    });
  });

  test("a deletion whose end could not be stored is finished in the same run", async () => {
    const root = scratch("data-unstored");
    let armed = false;
    let commits = 0;
    const engine = await started(root, { retry, fixture: { commit: (file) => (armed && file === mirrorLayout(root).fence && ++commits === 2 ? "before" : undefined) } });
    const a = await connect(root, engine, "alice");
    await engine.disconnect(a);
    await firstTryOver();
    armed = true;
    const answer = await engine.erase(a, both);
    const gone = await until(async () => (await stateIn(engine, a))?._tag === "Erased");
    expect({ answer, gone, keys: keysIn(root), folders: foldersIn(root), pending: await engine.inFence((fence) => fence.pending) }).toEqual({ answer: { _tag: "Done", state: "deleting", classes: both.map((name) => ({ name, result: "erased" })) }, gone: true, keys: [], folders: [], pending: [] });
  });

  test("an account of which the messages alone were deleted stays when its browser folder goes another way, in the same run and after a start, and its person signs it in again", async () => {
    const root = scratch("data-messages-alone");
    const engine = await started(root, { retry });
    const a = await connect(root, engine, "alice");
    await engine.disconnect(a);
    const deleted = await engine.erase(a, [mirrorClass]);
    rmSync(accountLayout(root, a).root, { recursive: true });
    await firstTryOver();
    const same = (await stateIn(engine, a))?._tag;
    await engine.close();
    const next = await started(root, { retry });
    await firstTryOver();
    expect({ state: Reflect.get(Object(deleted), "state"), same, later: (await stateIn(next, a))?._tag, again: await connect(root, next, "alice") }).toEqual({ state: "disconnected", same: "Disconnected", later: "Disconnected", again: a });
  });

  test("two deletions that an earlier version recorded, one for each class, do not end the account by themselves, and the same call does", async () => {
    const root = scratch("data-earlier-version");
    const first = await started(root);
    const a = await connect(root, first, "alice");
    await first.disconnect(a);
    await first.erase(a, [mirrorClass]);
    await first.close();
    inFenceFile(root, `INSERT INTO erasure (account, generation, selection, removed) VALUES ('${a}', 'earlier', '["${browserClass}"]', 1)`);
    rmSync(accountLayout(root, a).root, { recursive: true });
    const next = await started(root, { retry });
    await firstTryOver();
    const kept = (await stateIn(next, a))?._tag;
    const answer = await next.erase(a, both);
    expect({ kept, answer, state: (await stateIn(next, a))?._tag }).toEqual({ kept: "Disconnected", answer: { _tag: "Done", state: "erased", classes: both.map((name) => ({ name, result: "erased" })) }, state: "Erased" });
  });

  test("the deletion of the last class ends the account by itself, also when that end could not be stored at first", async () => {
    const root = scratch("data-last-class");
    let failing = false;
    let commits = 0;
    const engine = await started(root, { retry, fixture: { commit: (file) => (failing && file === mirrorLayout(root).fence && ++commits > 2 ? "before" : undefined) } });
    const a = await connect(root, engine, "alice");
    await engine.disconnect(a);
    await engine.erase(a, [mirrorClass]);
    failing = true;
    const answer = await engine.erase(a, [browserClass]);
    await firstTryOver();
    const waiting = (await stateIn(engine, a))?._tag;
    failing = false;
    expect({ answer, waiting, gone: await until(async () => (await stateIn(engine, a))?._tag === "Erased") }).toEqual({ answer: { _tag: "Done", state: "deleting", classes: [{ name: browserClass, result: "erased" }] }, waiting: "Disconnected", gone: true });
  });

  test("a deletion whose end could not be stored no longer counts once its person has signed in again, not even when the files of the account are lost later", async () => {
    const root = scratch("data-signed-in-again");
    let failing = false;
    let commits = 0;
    const engine = await started(root, { fixture: { commit: (file) => (failing && file === mirrorLayout(root).fence && ++commits > 2 ? "before" : undefined) } });
    const a = await connect(root, engine, "alice");
    await engine.disconnect(a);
    failing = true;
    const answer = await engine.erase(a, both);
    failing = false;
    const again = await connect(root, engine, "alice");
    await engine.disconnect(a);
    const { identities } = await engine.rows();
    await engine.close();
    rmSync(mirrorLayout(root).directoryOf(a), { recursive: true });
    rmSync(accountLayout(root, identities.find((row) => row.account === a)?.folder ?? "").root, { recursive: true });
    const next = await started(root);
    expect({ answer, again, state: (await stateIn(next, a))?._tag }).toEqual({ answer: { _tag: "Done", state: "deleting", classes: both.map((name) => ({ name, result: "erased" })) }, again: a, state: "Disconnected" });
  });

  test("the key of a repeated sign-in that could not go keeps the account deleting, and goes with it", async () => {
    const root = scratch("data-repeated-key");
    const credentials = fileCredentials(root);
    let refusing = false;
    const engine = await started(root, {
      retry,
      fixture: { credentials: { ...credentials, remove: (ref) => (refusing ? Effect.succeed({ _tag: "Unavailable", cause: "Denied" }) : credentials.remove(ref)) } },
    });
    const a = await connect(root, engine, "alice");
    await engine.disconnect(a);
    refusing = true;
    const prepared = await prepareFor(root, engine, "alice");
    const back = await engine.publish(prepared, "alice");
    await engine.disconnect(a);
    const deleted = await engine.erase(a, both);
    const between = keysIn(root);
    refusing = false;
    const gone = await until(async () => (await stateIn(engine, a))?._tag === "Erased");
    expect({ back, deleted, between, gone, keys: keysIn(root) }).toEqual({
      back: { _tag: "Connected", account: a, connection: 3 },
      deleted: { _tag: "Done", state: "deleting", classes: [{ name: "browser", result: "erased" }, { name: "mirror", result: "held", cause: "locked" }] },
      between: [a, prepared.folder].toSorted(),
      gone: true,
      keys: [],
    });
  });

  test("a deletion takes the folder, the store and the key of a refused sign-in with the account that could not go before", async () => {
    const root = scratch("data-refused");
    let listed = true;
    const engine = await started(root, { table: Effect.suspend(() => (listed ? Effect.succeed([]) : unlisted)) });
    const [a, b] = [await connect(root, engine, "alice"), await connect(root, engine, "bob")];
    await engine.disconnect(a);
    listed = false;
    const prepared = await prepareFor(root, engine, "alice");
    const back = await engine.publish(prepared, "alice", "one");
    listed = true;
    const before = foldersIn(root);
    const deleted = await engine.erase(a, both);
    expect({ back, before, deleted, folders: foldersIn(root), store: existsSync(mirrorLayout(root).fileOf(prepared.folder, "g1")), keys: keysIn(root), signedIn: signedInAs(root, b) }).toEqual({
      back: { _tag: "Refused", reason: "limit" },
      before: [a, b, prepared.folder].toSorted(),
      deleted: { _tag: "Done", state: "erased", classes: [{ name: "browser", result: "erased" }, { name: "mirror", result: "erased" }] },
      folders: [b],
      store: false,
      keys: [b],
      signedIn: "bob",
    });
  });

  test("the class browser takes the folder of an earlier sign-in with it that could not go before", async () => {
    const root = scratch("data-former");
    let listed = true;
    const engine = await started(root, { table: Effect.suspend(() => (listed ? Effect.succeed([]) : unlisted)) });
    const a = await connect(root, engine, "alice");
    await engine.disconnect(a);
    listed = false;
    const prepared = await prepareFor(root, engine, "alice");
    const back = await engine.publish(prepared, "alice");
    listed = true;
    await engine.disconnect(a);
    const before = foldersIn(root);
    const deleted = await engine.erase(a, [browserClass]);
    expect({ back, before, deleted, folders: foldersIn(root) }).toEqual({
      back: { _tag: "Connected", account: a, connection: 3 },
      before: [a, prepared.folder].toSorted(),
      deleted: { _tag: "Done", state: "disconnected", classes: [{ name: "browser", result: "erased" }, { name: "mirror", result: "retained" }] },
      folders: [],
    });
  });

  test("beside an open change of the store key nothing is deleted and each class is held", async () => {
    const root = scratch("data-rotation");
    const engine = await started(root);
    const a = await connect(root, engine, "alice");
    await engine.disconnect(a);
    await engine.inFence((fence) => fence.rotating(a, "g1", "g2"));
    const deleted = await engine.erase(a, both);
    expect({ deleted, folder: signedInAs(root, a), stores: storesIn(root), keys: keysIn(root), pending: await engine.inFence((fence) => fence.pending) }).toEqual({
      deleted: { _tag: "Done", state: "disconnected", classes: both.map((name) => ({ name, result: "held", cause: "rotationOpen" })) },
      folder: "alice",
      stores: [a],
      keys: [a],
      pending: [],
    });
  });

  test("a stored file that cannot go holds the class mirror and keeps the account, and the same call finishes it later", async () => {
    const root = scratch("data-stuck");
    const engine = await started(root);
    const a = await connect(root, engine, "alice");
    await engine.disconnect(a);
    const [lifetime] = (await engine.rows()).lifetimes;
    const stuck = `${mirrorLayout(root).fileOf(a, lifetime?.generation ?? "")}-journal`;
    mkdirSync(path.join(stuck, "inner"), { recursive: true });
    const first = await engine.erase(a, both);
    rmSync(stuck, { recursive: true });
    expect({ first, keys: keysIn(root), second: await engine.erase(a, [mirrorClass]), state: await stateIn(engine, a) }).toEqual({
      first: { _tag: "Done", state: "deleting", classes: [{ name: "browser", result: "erased" }, { name: "mirror", result: "held", cause: "fileError" }] },
      keys: [],
      second: { _tag: "Done", state: "erased", classes: [{ name: "mirror", result: "erased" }] },
      state: { _tag: "Erased", connection: 3 },
    });
  });
});
