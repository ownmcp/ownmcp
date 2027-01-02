import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { accountLayout } from "@ownmcp.dev/browser/profile";
import { DataClass } from "@ownmcp.dev/contracts/account-data";
import { WritePage } from "@ownmcp.dev/contracts/attempt";
import { type Executor, ReplyLost } from "@ownmcp.dev/core/executor";
import { ready, unavailable } from "@ownmcp.dev/mirror/credential";
import { mirrorClass } from "@ownmcp.dev/mirror/erase";
import type { CaptureOwner } from "@ownmcp.dev/mirror/fence";
import { storageReport } from "@ownmcp.dev/mirror/storage-doctor";
import { Duration, Effect, Schema } from "effect";
import { onDisk, onVolume } from "../test/full-disk.ts";
import { scratch } from "../test/harness.ts";
import { fileCredentials, keyFile } from "../test/mirror-start.ts";
import { actionOver, callAction, fixtureSite } from "../test/platform-engine.ts";
import { answerOf, assistantAt, closeAll, decodeAttempts, grantedIn, joinedIn, startedAt, until } from "../test/registered-accounts.ts";
import { connect, type Engine, engineAt, filledStoresIn, inFenceFile, keysIn, recordingKeysIn, recordingsIn, type Seams } from "../test/saved-accounts.ts";
import { browserClass, captureClass } from "./account-erasers.ts";
import { deleteCaptures } from "./capture-actions.ts";
import { mirrorLayout } from "./mirror-layout.ts";
import { owner, Principal } from "./profiles.ts";

const engines: Array<Engine> = [];

afterEach(async () => {
  for (const engine of engines.splice(0).reverse()) await engine.close();
  await closeAll();
});

const started = async (root: string, seams?: Seams) => {
  const engine = await engineAt(root, seams);
  engines.push(engine);
  return engine;
};

const decodeWrites = Schema.decodeUnknownSync(Schema.toType(WritePage));

const host = "shop.example:8443";

const site: CaptureOwner = { _tag: "Site", site: host, profile: "desk" };

const ownedBy = (account: string): CaptureOwner => ({ _tag: "Account", account });

const retry = Duration.millis(20);

const lockable = (root: string) => {
  const credentials = fileCredentials(root);
  const refused = unavailable("DefaultLocked");
  const state = { locked: false };
  const service: typeof credentials = { ...credentials, create: (ref, key) => Effect.suspend(() => (state.locked ? Effect.succeed(refused) : credentials.create(ref, key))), remove: (ref) => Effect.suspend(() => (state.locked ? Effect.succeed(refused) : credentials.remove(ref))), keyring: Effect.sync(() => (state.locked ? refused : ready)) };
  return { state, service };
};

const withRegister = async (root: string, seams?: Seams) => {
  const engine = await started(root, seams);
  await engine.run(engine.stores.ensure);
  return engine;
};

const stateIn = async (engine: Engine, account: string) => (await engine.known()).find((row) => row.account === account)?.held?._tag;

const allGone = (root: string) => [recordingsIn(root), recordingKeysIn(root)].every((names) => names.length === 0);

const filesIn = (directory: string) => readdirSync(directory, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => path.join(entry.parentPath, entry.name));

const loseFence = (root: string) => {
  const { fence } = mirrorLayout(root);
  for (const file of [fence, `${fence}-wal`, `${fence}-shm`]) rmSync(file, { force: true });
};

describe("the recordings of an account", () => {
  test("stay when its messages alone are deleted, and go with all its data, while those of another account and of a site stay readable", async () => {
    const root = scratch("capture-account");
    const engine = await started(root);
    const [a, b] = [await connect(root, engine, "alice"), await connect(root, engine, "bob")];
    const ids = { a: await engine.record(ownedBy(a)), b: await engine.record(ownedBy(b)), site: await engine.record(site) };
    await engine.disconnect(a);
    const messages = await engine.erase(a, [mirrorClass]);
    const kept = await engine.recorded(ownedBy(a));
    const all = await engine.erase(a, [mirrorClass, browserClass, captureClass]);
    expect({ messages, kept, all, state: await stateIn(engine, a), folders: recordingsIn(root), keys: recordingKeysIn(root), left: [await engine.recorded(ownedBy(b)), await engine.recorded(site)] }).toEqual({
      messages: { _tag: "Done", state: "disconnected", classes: [{ name: "mirror", result: "erased" }, { name: "browser", result: "retained" }, { name: "capture", result: "retained" }] },
      kept: [ids.a],
      all: { _tag: "Done", state: "erased", classes: ["mirror", "browser", "capture"].map((name) => ({ name, result: "erased" })) },
      state: "Erased",
      folders: [b],
      keys: [b],
      left: [[ids.b], [ids.site]],
    });
  });

  test("keep their account listed as disconnected while its other data is held", async () => {
    const root = scratch("capture-shown");
    const { state, service } = lockable(root);
    const engine = await started(root, { fixture: { credentials: service } });
    const account = await connect(root, engine, "alice");
    await engine.record(ownedBy(account));
    await engine.disconnect(account);
    state.locked = true;
    const answer = await engine.erase(account, [mirrorClass, browserClass]);
    const listed = await engine.run(engine.source.known);
    expect({ answer, listed: listed.map((row) => row.state) }).toEqual({
      answer: { _tag: "Done", state: "disconnected", classes: [{ name: "mirror", result: "held", cause: "locked" }, { name: "browser", result: "erased" }, { name: "capture", result: "retained" }] },
      listed: ["disconnected"],
    });
  });

  test("keep an account whose other data an earlier version was deleting, and their deletion ends it in the same run, while an account without recordings ends by itself", async () => {
    const root = scratch("capture-earlier-version");
    const first = await started(root);
    const [a, b] = [await connect(root, first, "alice"), await connect(root, first, "bob")];
    await first.record(ownedBy(a));
    for (const account of [a, b]) {
      await first.disconnect(account);
      await first.erase(account, [mirrorClass]);
    }
    await first.close();
    inFenceFile(root, `UPDATE erasure SET selection = '["${browserClass}","${mirrorClass}"]', requested = NULL`);
    for (const account of [a, b]) rmSync(accountLayout(root, account).root, { recursive: true });
    const next = await started(root, { retry });
    const ended = await until(async () => (await stateIn(next, b)) === "Erased");
    await Bun.sleep(5 * Duration.toMillis(retry));
    const kept = await stateIn(next, a);
    const cause = await next.eraseCaptures(ownedBy(a));
    expect({ ended, kept, cause, state: await stateIn(next, a), gone: allGone(root) }).toEqual({ ended: true, kept: "Disconnected", cause: undefined, state: "Erased", gone: true });
  });

  for (const order of [[mirrorClass, browserClass], [browserClass, mirrorClass]] as const) {
    test(`end the account when they go last, after ${order.join(" and then ")}`, async () => {
      const root = scratch("capture-last");
      const engine = await started(root);
      const account = await connect(root, engine, "alice");
      await engine.record(ownedBy(account));
      await engine.disconnect(account);
      for (const name of order) await engine.erase(account, [name]);
      const kept = await stateIn(engine, account);
      const cause = await engine.eraseCaptures(ownedBy(account));
      expect({ kept, cause, state: await stateIn(engine, account), gone: allGone(root) }).toEqual({ kept: "Disconnected", cause: undefined, state: "Erased", gone: true });
    });

    test(`end the account by themselves when a locked keychain held them, after ${order.join(" and then ")}`, async () => {
      const root = scratch("capture-last-held");
      const { state, service } = lockable(root);
      const engine = await started(root, { retry, fixture: { credentials: service } });
      const account = await connect(root, engine, "alice");
      await engine.record(ownedBy(account));
      await engine.disconnect(account);
      for (const name of order) await engine.erase(account, [name]);
      state.locked = true;
      const cause = await engine.eraseCaptures(ownedBy(account));
      state.locked = false;
      const ended = await until(async () => (await stateIn(engine, account)) === "Erased");
      expect({ cause, ended, gone: allGone(root) }).toEqual({ cause: "locked", ended: true, gone: true });
    });
  }

  for (const [name, deleted] of [["nothing", []], ["the messages alone", [mirrorClass]], ["the recordings alone", [captureClass]]] as const) {
    test(`leave an account of which a person deleted ${name} before, though its other files went another way, and its person signs it in again`, async () => {
      const root = scratch("capture-files-gone");
      const engine = await started(root, { retry });
      const account = await connect(root, engine, "alice");
      await engine.record(ownedBy(account));
      await engine.disconnect(account);
      if (deleted.length > 0) await engine.erase(account, deleted);
      for (const directory of [accountLayout(root, account).root, mirrorLayout(root).directoryOf(account)]) rmSync(directory, { recursive: true, force: true });
      const cause = await engine.eraseCaptures(ownedBy(account));
      await Bun.sleep(5 * Duration.toMillis(retry));
      expect({ cause, state: await stateIn(engine, account), gone: allGone(root), again: await connect(root, engine, "alice") }).toEqual({ cause: undefined, state: "Disconnected", gone: true, again: account });
    });
  }

  for (const order of [[mirrorClass, browserClass], [browserClass, mirrorClass]] as const) {
    test(`end the account at the next start when the engine stops before that end, after ${order.join(" and then ")}`, async () => {
      const root = scratch("capture-stopped");
      const first = await started(root, { stores: (stores) => ({ ...stores, finish: () => Effect.die(new Error("The engine stops here.")) }) });
      const account = await connect(root, first, "alice");
      await first.record(ownedBy(account));
      await first.disconnect(account);
      for (const name of order) await first.erase(account, [name]);
      const cause = await first.eraseCaptures(ownedBy(account));
      const before = await stateIn(first, account);
      await first.close();
      const next = await started(root);
      expect({ cause, before, state: await stateIn(next, account), gone: allGone(root) }).toEqual({ cause: undefined, before: "Disconnected", state: "Erased", gone: true });
    });
  }

  test("end the account only after a sign-in that is open for it", async () => {
    const root = scratch("capture-signing-in");
    const signIn = { open: false };
    const engine = await started(root, { retry, repairs: () => Effect.sync(() => signIn.open) });
    const account = await connect(root, engine, "alice");
    await engine.record(ownedBy(account));
    await engine.disconnect(account);
    for (const name of [mirrorClass, browserClass] as const) await engine.erase(account, [name]);
    signIn.open = true;
    const cause = await engine.eraseCaptures(ownedBy(account));
    await Bun.sleep(5 * Duration.toMillis(retry));
    const during = await stateIn(engine, account);
    signIn.open = false;
    const ended = await until(async () => (await stateIn(engine, account)) === "Erased");
    expect({ cause, during, ended, gone: allGone(root) }).toEqual({ cause: undefined, during: "Disconnected", ended: true, gone: true });
  });

  test.skipIf(onVolume).each([1, 2, 3, 4, 5])("end the account by themselves once there is room, when the disk gets full at write %i of their deletion", async (count) => {
    await onDisk("capture-full-end", async (disk) => {
      const engine = await engineAt(disk.root, { fixture: { carrier: disk.carrier }, retry });
      const account = await connect(disk.root, engine, "alice");
      await engine.record(ownedBy(account));
      await engine.disconnect(account);
      for (const name of [browserClass, mirrorClass] as const) await engine.erase(account, [name]);
      await Bun.sleep(5 * Duration.toMillis(retry));
      disk.fillAtWrite(count);
      const answer = await engine.eraseCaptures(ownedBy(account)).catch(({ _tag }: { readonly _tag: string }) => _tag);
      disk.free();
      if (answer === "StorageFull") await engine.eraseCaptures(ownedBy(account));
      const ended = await until(async () => (await stateIn(engine, account)) === "Erased");
      await engine.close();
      expect({ ended, gone: allGone(disk.root) }).toEqual({ ended: true, gone: true });
    });
  });
});

const child = path.join(import.meta.dir, "..", "test", "mirror-start-child.ts");

const inChild = async (root: string, ...words: ReadonlyArray<string>) => {
  const spawned = Bun.spawn([process.execPath, child, root, ...words], { stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr] = await Promise.all([new Response(spawned.stdout).text(), new Response(spawned.stderr).text(), spawned.exited]);
  return stdout.trim().split("\n").at(-1) || stderr.trim();
};

const Recorded = Schema.Struct({ entries: Schema.Record(Schema.String, Schema.Array(Schema.Number)), folders: Schema.Array(Schema.String), refs: Schema.Array(Schema.Struct({ purpose: Schema.String, account: Schema.String, generation: Schema.String })), former: Schema.Array(Schema.String) });

const recordedIn = async (root: string, accounts: ReadonlyArray<string>, former = "none") => Schema.decodeUnknownSync(Recorded)(JSON.parse(await inChild(root, "recorded", accounts.join(","), former)));

test.each(["mirror", "capture"])("a deletion of all data that the end of the engine cuts at the %s key is over after the next start, and the recordings of another account and of the site, the log and an unclear write stay", async (at) => {
  const root = scratch("capture-cut");
  const accounts = await joinedIn(root, 2);
  const [a = "", b = ""] = accounts;
  grantedIn(root, { [a]: "readWrite", [b]: "read" });
  const site = fixtureSite();
  const executor: Executor = { ...site.executor, write: ({ operation }) => Effect.fail(new ReplyLost({ operation })) };
  const first = await startedAt(root, () => Effect.succeed(executor));
  const { outcome } = await assistantAt(first.target);
  const unclear = await outcome("send_message", { account: a, conversation: "c-1", text: "hi", intentId: "i-1" });
  await callAction(first.target, "account disconnect", { account: a });
  const writesOf = async (target: typeof first.target) => decodeWrites(await callAction(target, "activity writes", { account: a })).writes.map(({ tool, state }) => ({ tool, state }));
  const before = await writesOf(first.target);
  await first.stop();
  const made = await inChild(root, "record", accounts.join(","));
  const held = await recordedIn(root, accounts);
  const killed = await inChild(root, "cut", a, at);
  const next = await startedAt(root, () => Effect.succeed(executor));
  const repeated = await answerOf(actionOver(next.target, "account delete-data", { account: a, classes: DataClass.literals }));
  const listed = await next.stateOf(a);
  const after = await writesOf(next.target);
  await next.stop();
  const mine = held.refs.filter(({ account }) => account === `account/${a}`);
  const left = await recordedIn(root, accounts, JSON.stringify(mine));
  expect({ unclear, before, made, entries: held.entries, killed, repeated, listed, after, left: { entries: left.entries, folders: left.folders, refs: left.refs.length, former: left.former }, stores: filledStoresIn(root), keys: keysIn(root) }).toEqual({
    unclear: "OutcomeUnknown",
    before: [{ tool: "send_message", state: "maybe_committed" }],
    made: "",
    entries: { [a]: [1], [b]: [1], site: [1] },
    killed: `killed-after-${at}`,
    repeated: ["InputInvalid", ["/account"]],
    listed: undefined,
    after: before,
    left: { entries: { [a]: [], [b]: [1], site: [1] }, folders: [b], refs: 2, former: ["Missing"] },
    stores: [b],
    keys: [b],
  });
});

describe("the deletion of recordings", () => {
  test("removes a file whose key is lost, which the list names before", async () => {
    const root = scratch("capture-lost-key");
    const first = await withRegister(root);
    await first.record(site);
    await first.close();
    for (const file of filesIn(path.dirname(keyFile(root, { purpose: "capture", account: "site/x", generation: "x" })))) rmSync(file);
    const next = await started(root);
    const before = (await next.captureOwners()).map(({ owner, opens }) => ({ owner, opens }));
    const cause = await next.eraseCaptures(site);
    expect({ before, cause, after: await next.captureOwners(), files: recordingsIn(root, "Site") }).toEqual({ before: [{ owner: site, opens: false }], cause: undefined, after: [], files: [] });
  });

  test("ends on a full disk", async () => {
    await onDisk("capture-full", async (disk) => {
      const engine = await withRegister(disk.root, { fixture: { carrier: disk.carrier }, retry });
      await engine.record(site);
      disk.fill();
      const first = await engine.eraseCaptures(site).catch(({ _tag }: { readonly _tag: string }) => _tag);
      const files = filesIn(mirrorLayout(disk.root).captures);
      disk.free();
      const ended = await until(async () => (await engine.captureOwners()).length === 0 || (await engine.eraseCaptures(site)) === undefined);
      await engine.close();
      expect({ first, files, ended, keys: recordingKeysIn(disk.root, "Site") }).toEqual({ first: onVolume ? undefined : "StorageFull", files: [], ended: true, keys: [] });
    });
  });

  test("is held while the keychain is locked, removes the file at once, and ends by itself after the unlock", async () => {
    const root = scratch("capture-locked");
    const { state, service } = lockable(root);
    const engine = await withRegister(root, { retry, fixture: { credentials: service } });
    await engine.record(site);
    state.locked = true;
    const cause = await engine.eraseCaptures(site);
    await Bun.sleep(5 * Duration.toMillis(retry));
    const held = { files: filesIn(mirrorLayout(root).captures), keys: recordingKeysIn(root, "Site").length, owners: (await engine.captureOwners()).length };
    state.locked = false;
    const ended = await until(async () => recordingKeysIn(root, "Site").length === 0 && (await engine.captureOwners()).length === 0);
    expect({ cause, held, ended }).toEqual({ cause: "locked", held: { files: [], keys: 1, owners: 1 }, ended: true });
  });

  test("follows a recording that a locked keychain kept from starting, without a restart", async () => {
    const root = scratch("capture-refused");
    const { state, service } = lockable(root);
    const engine = await withRegister(root, { retry, fixture: { credentials: service } });
    await Bun.sleep(5 * Duration.toMillis(retry));
    state.locked = true;
    const refused = await engine.record(site).catch((error: unknown) => Object(error).cause);
    const listed = (await engine.captureOwners()).length;
    state.locked = false;
    const ended = await until(async () => (await engine.captureOwners()).length === 0);
    expect({ refused, listed, ended }).toEqual({ refused: "locked", listed: 1, ended: true });
  });

  test("follows a recording whose start the end of the engine cut, at the next start", async () => {
    const root = scratch("capture-cut-start");
    const first = await withRegister(root);
    await first.record(site);
    await first.close();
    inFenceFile(root, "UPDATE capture SET state = 'new'");
    const before = [filesIn(mirrorLayout(root).captures).length > 0, recordingKeysIn(root, "Site").length];
    const next = await started(root);
    expect({ before, owners: await next.captureOwners(), files: filesIn(mirrorLayout(root).captures), keys: recordingKeysIn(root, "Site") }).toEqual({ before: [true, 1], owners: [], files: [], keys: [] });
  });
});

test("recordings of a site beside a lost account register are data of the device: the register is missing and no new one is made", async () => {
  const root = scratch("capture-no-register");
  const first = await withRegister(root);
  await first.record(site);
  await first.close();
  loseFence(root);
  const next = await started(root);
  const states = [(await next.mirror())._tag];
  const answers = [await next.run(Effect.flip(next.stores.ensure)), await next.eraseCaptures(site).catch((error: unknown) => error)].map((error) => Object(error)._tag);
  const seen = (await next.run(next.stores.look)).find(({ store }) => store === "accounts")?.state;
  states.push((await next.mirror())._tag);
  expect({ states, answers, seen, made: existsSync(mirrorLayout(root).fence), kept: recordingsIn(root, "Site").length }).toEqual({ states: ["Unavailable", "Unavailable"], answers: ["StoreMissing", "StoreMissing"], seen: "missing", made: false, kept: 1 });
});

describe("capture delete", () => {
  test("lists the owners without a name, is refused to an assistant and for two names, and takes a site as a person writes it", async () => {
    const root = scratch("capture-action");
    const seeded = await started(root);
    const account = await connect(root, seeded, "alice");
    await seeded.record(ownedBy(account));
    await seeded.record(site);
    await seeded.close();
    const { target } = await startedAt(root, () => Effect.succeed(fixtureSite().executor));
    const { listed, outcome } = await assistantAt(target);
    const ask = (input: { readonly account?: string; readonly site?: string }) => answerOf(actionOver(target, "capture delete", input));
    const owners = [{ account, bytes: expect.any(Number), opens: true }, { site: host, bytes: expect.any(Number), opens: true }];
    const answers = { all: await ask({}), assistant: await outcome("ownmcp_capture_delete", {}), both: await ask({ account, site: host }), unknown: await ask({ site: "other.example" }), upper: await ask({ site: host.toUpperCase() }), account: await ask({ account }) };
    const { attempts } = decodeAttempts(await callAction(target, "activity device", {}));
    expect({ answers, tools: (await listed()).filter((name) => name.includes("capture")), attempts: attempts.map(({ action, target: named, outcome: ended }) => [action, named, ended]).toReversed() }).toEqual({
      answers: {
        all: { deletion: null, owners: expect.arrayContaining(owners) },
        assistant: -32602,
        both: ["InputInvalid", ["/site"]],
        unknown: { deletion: { result: "erased" }, owners: expect.arrayContaining(owners) },
        upper: { deletion: { result: "erased" }, owners: owners.slice(0, 1) },
        account: { deletion: { result: "erased" }, owners: [] },
      },
      tools: [],
      attempts: [
        ["capture delete", account, { kind: "failed", error: "InputInvalid" }],
        ["capture delete", null, { kind: "returned", state: "erased" }],
        ["capture delete", null, { kind: "returned", state: "erased" }],
        ["capture delete", account, { kind: "returned", state: "erased" }],
      ],
    });
  });

  test("leaves the host of a site in no path, key name, log line, activity or storage report, and storage reclaim offers no recording", async () => {
    const root = scratch("capture-host");
    const { state, service } = lockable(root);
    const seeded = await started(root, { retry, fixture: { credentials: service } });
    const account = await connect(root, seeded, "alice");
    await seeded.record(ownedBy(account));
    await seeded.record(site);
    state.locked = true;
    const cause = await seeded.eraseCaptures(site);
    await Bun.sleep(5 * Duration.toMillis(retry));
    state.locked = false;
    await seeded.record(site);
    await seeded.close();
    const [own = ""] = filesIn(path.join(mirrorLayout(root).captures, "account"));
    writeFileSync(`${own}.migration`, "looks like the copy that a mirror leaves");
    const before = { paths: filesIn(root), report: JSON.stringify(await Effect.runPromise(storageReport(root))) };
    const { target, stop, logs } = await startedAt(root, () => Effect.succeed(fixtureSite().executor));
    const shown = Object(await callAction(target, "storage show", {}));
    await callAction(target, "capture delete", { site: host });
    const device = await callAction(target, "activity device", {});
    await stop();
    const report = await Effect.runPromise(storageReport(root));
    const written = filesIn(root).filter((file) => file.endsWith(".json")).map((file) => readFileSync(file, "utf8"));
    const texts = { paths: [...before.paths, ...filesIn(root)], logs: [...seeded.logs, ...logs], shown: [JSON.stringify(shown)], device: [JSON.stringify(device)], report: [before.report, JSON.stringify(report)], written };
    expect({ cause, named: Object.entries(texts).filter(([, lines]) => lines.some((line) => line.includes("shop.example"))).map(([name]) => name), selections: shown.selections, capture: JSON.stringify(shown).includes('"capture"'), told: logs.length > 0 }).toEqual({ cause: "locked", named: [], selections: [], capture: true, told: true });
  });

  for (const [stored, addresses] of [
    ["shop.example:8443", ["https://shop.example:8443/items?page=2", " Shop.Example:8443 "]],
    ["shop.example", ["https://shop.example/", "shop.example:443", "shop.example/login?next=https://other.example/cart"]],
    ["xn--bcher-kva.example", ["bücher.example", "https://BÜCHER.example/"]],
  ] as const) {
    test(`finds the recordings of ${stored} under each address that a person can copy`, async () => {
      const engine = await withRegister(scratch("capture-address"));
      const left = [];
      for (const address of addresses) {
        await engine.record({ _tag: "Site", site: stored, profile: "desk" });
        left.push(await engine.run(Effect.provideService(deleteCaptures({ site: address }), Principal, owner)));
      }
      expect(left).toEqual(addresses.map(() => ({ deletion: { result: "erased" }, owners: [] })));
    });
  }
});
