import { afterEach, describe, expect, test } from "bun:test";
import { symlinkSync } from "node:fs";
import path from "node:path";
import { firstConnection } from "@ownmcp.dev/core/account";
import { Effect, Result } from "effect";
import { connectEngineAt, scriptedBrowser } from "../test/connect-engine.ts";
import { type Disk, onDisk } from "../test/full-disk.ts";
import { scratch } from "../test/harness.ts";
import { callAction, integration } from "../test/platform-engine.ts";
import { holding, whileHeld } from "../test/registered-accounts.ts";
import { connect, type Engine, engineAt, foldersIn, inFenceFile, keysIn, personOf, prepareFor, signedInAs, storesIn } from "../test/saved-accounts.ts";
import type { Published } from "./saved-accounts.ts";

const closers: Array<() => Promise<unknown>> = [];

afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
});

type Around = <A, E>(write: Effect.Effect<A, E>) => Effect.Effect<A, E>;

const hindrances: ReadonlyArray<readonly [string, string, boolean, (disk: Disk) => Around]> = [
  ["on a disk that is full from then on", "StorageFull", false, (disk) => (write) => Effect.andThen(Effect.sync(() => disk.fill()), write)],
  ["on a disk that is full for this write only", "StorageFull", true, (disk) => (write) => Effect.ensuring(Effect.andThen(Effect.sync(() => disk.fill()), write), Effect.sync(disk.free))],
  ["while another process holds the list", "NotSaved", true, ({ root }) => (write) => Effect.acquireUseRelease(Effect.promise(() => holding(root)), () => write, (release) => Effect.promise(release))],
];

type Saving = (root: string, engine: Engine, account: string) => Promise<string>;

const answered = async (engine: Engine, work: Effect.Effect<Published, { readonly _tag: string }>) => (await engine.run(Effect.map(Effect.result(work), Result.merge)))._tag;

const adding =
  (subject: string): Saving =>
  async (root, engine) =>
    answered(engine, engine.saved.publish(await prepareFor(root, engine, subject), personOf(subject), "several"));

const repairing: Saving = async (_, engine, account) => {
  const row = (await engine.known()).find((held) => held.account === account);
  return answered(engine, engine.saved.confirm(account, row?.held?.connection ?? 0, "several", personOf("ann")));
};

const savings: ReadonlyArray<readonly [string, Saving, number]> = [
  ["a new account", adding("bob"), 2],
  ["an account whose person comes back", adding("ann"), 1],
  ["a repaired account", repairing, 1],
];

const heldIn = async (root: string, engine: Engine, account: string) => {
  const rows = await engine.rows();
  const folder = rows.identities.find((identity) => identity.account === account)?.folder ?? "";
  return { ...rows, known: await engine.known(), folders: foldersIn(root), stores: storesIn(root), keys: keysIn(root), signedIn: signedInAs(root, folder) };
};

const engineOver = async ({ root, carrier }: Disk) => {
  let around: Around | undefined;
  const through: Around = (write) =>
    Effect.suspend(() => {
      const once = around;
      around = undefined;
      return once === undefined ? write : once(write);
    });
  const engine = await engineAt(root, { fixture: { carrier }, registry: (held) => ({ ...held, enrol: (...given) => through(held.enrol(...given)), connect: (...given) => through(held.connect(...given)) }) });
  closers.push(engine.close);
  return { engine, hinderNext: (next: Around) => void (around = next) };
};

const connectedIn = async (root: string, engine: Engine, account: string) => ({ ...(await heldIn(root, engine, account)), store: await engine.statusOf(account), message: await engine.messageIn(account) });

describe("the list of accounts refuses the write", () => {
  test.each(savings.flatMap(([what, save, accounts]) => hindrances.map(([where, refusal, clears, hinder]) => [what, where, save, accounts, refusal, clears, hinder] as const)))(
    "of %s %s: the next sign-in leaves everything as it was before, and the same one then connects",
    (_, __, save, accounts, refusal, clears, hinder) =>
      onDisk("unsaved", async (disk) => {
        const { root } = disk;
        const { engine, hinderNext } = await engineOver(disk);
        const account = await connect(root, engine, "ann");
        await engine.disconnect(account);
        const before = await heldIn(root, engine, account);
        hinderNext(hinder(disk));
        const refused = await save(root, engine, account);
        disk.free();
        const atOnce = await heldIn(root, engine, account);
        await engine.run(Effect.flatMap(engine.saved.prepare(integration), ({ attempt }) => engine.saved.abandon(attempt)));
        const next = await heldIn(root, engine, account);
        const again = await save(root, engine, account);
        const after = await heldIn(root, engine, account);
        await engine.close();
        expect({ refused, atOnce: clears ? atOnce : before, next, again, after: [after.known.length, after.folders.length, after.stores.length, after.candidates, after.removals] }).toEqual({ refused: refusal, atOnce: before, next: before, again: "Connected", after: [accounts, accounts, accounts, [], []] });
      }),
  );

  test.each((["Active", "Paused"] as const).flatMap((state) => hindrances.map(([where, refusal, , hinder]) => [state, where, refusal, hinder] as const)))(
    "of a repaired account that is %s %s: its state, its connection, its open store and its folder stay, and the next repair connects",
    (state, _, refusal, hinder) =>
      onDisk("unsaved-there", async (disk) => {
        const { root } = disk;
        const { engine, hinderNext } = await engineOver(disk);
        const account = await connect(root, engine, "ann");
        if (state === "Paused") await engine.run(engine.turns.pause(account));
        const before = await connectedIn(root, engine, account);
        hinderNext(hinder(disk));
        const refused = await repairing(root, engine, account);
        disk.free();
        const atOnce = await connectedIn(root, engine, account);
        const again = await repairing(root, engine, account);
        const after = await connectedIn(root, engine, account);
        await engine.close();
        const held = { ...firstConnection, _tag: state };
        expect({ held: before.known.map((row) => row.held), signedIn: before.signedIn, store: before.store }).toEqual({ held: [held], signedIn: "ann", store: "ready" });
        expect({ refused, atOnce, again, after }).toEqual({ refused: refusal, atOnce: before, again: "Connected", after: { ...before, known: before.known.map((row) => ({ ...row, held: { ...held, connection: 2 } })) } });
      }),
  );
});

const signingIn = async (disk: Disk) => {
  for (const beside of ["keys", "browser"]) symlinkSync(scratch(`full-${beside}`), path.join(disk.root, beside), "junction");
  const browser = scriptedBrowser(disk.root);
  const engine = await connectEngineAt(disk.root, browser, { fixture: { carrier: disk.carrier } });
  closers.push(engine.stop);
  const connecting = async (request: Parameters<typeof engine.start>[0]) => {
    const started = await engine.send(request);
    if (!("attempt" in started)) return started.error;
    const { attempt } = started;
    const waiting = await engine.waits(attempt);
    if ("state" in waiting && waiting.state === "waiting") {
      browser.signsIn("bob");
      browser.closes();
    }
    const ended = await engine.ends(attempt);
    return "error" in ended ? ended.error : ended.state;
  };
  const left = () => ({ folders: foldersIn(disk.root).length, stores: storesIn(disk.root).length, keys: keysIn(disk.root).length, rows: ["identity", "lifetime", "candidate", "removal"].map((table) => inFenceFile(disk.root, `SELECT count(*) FROM ${table}`)[0]?.[0]) });
  return { engine, connecting, left, accounts: async () => (await engine.list()).accounts };
};

const whole = { folders: 1, stores: 1, keys: 1, rows: [1, 1, 0, 0] };

const addedAtWrite = (count: number) =>
  onDisk("full-add", async (disk) => {
    const { engine, connecting, left, accounts } = await signingIn(disk);
    disk.fillAtWrite(count);
    const first = await connecting({ integration });
    disk.free();
    const [saved] = await accounts();
    const next = await connecting(saved === undefined ? { integration } : { account: saved.selector });
    const states = (await accounts()).map(({ state }) => state);
    await engine.stop();
    return { met: disk.met(), step: { count, first, saved: saved !== undefined, next, states, left: left() } };
  });

describe("a person who adds an account", () => {
  test("on a disk that gets full at any write learns it or gets the account, and the next sign-in leaves one whole account", async () => {
    const steps = [];
    for (let count = 1; ; count += 1) {
      const { met, step } = await addedAtWrite(count);
      if (!met) break;
      steps.push(step);
    }
    console.log(`The disk got full at ${steps.length} writes of an add: ${steps.map(({ first, saved }) => `${first}${saved ? " and saved" : ""}`).join(", ")}.`);
    expect(steps.filter(({ first, saved }) => first !== "StorageFull" && !(first === "connected" && saved))).toEqual([]);
    expect(steps.map(({ next, states, left }) => ({ next, states, left }))).toEqual(steps.map(() => ({ next: "connected", states: ["active"], left: whole })));
    expect(steps.some(({ first, saved }) => first === "StorageFull" && !saved)).toBe(true);
  }, 300_000);

  test("or repairs it while another process holds the list learns that nothing was saved, and the same sign-in connects afterwards", () =>
    onDisk("held-add", async (disk) => {
      const { engine, connecting, left, accounts } = await signingIn(disk);
      const add = await whileHeld(disk.root, () => connecting({ integration }));
      const none = [await accounts(), left()];
      const added = await connecting({ integration });
      const [saved] = await accounts();
      if (saved === undefined) throw new Error("The account is not in the list.");
      await callAction(engine.target, "account disconnect", { account: saved.selector });
      const repair = await whileHeld(disk.root, () => connecting({ account: saved.selector }));
      const kept = [(await accounts()).map(({ state }) => state), left()];
      const repaired = await connecting({ account: saved.selector });
      const states = (await accounts()).map(({ state }) => state);
      await engine.stop();
      expect({ add, none, added, repair, kept, repaired, states }).toEqual({ add: "NotSaved", none: [[], { folders: 0, stores: 0, keys: 0, rows: [0, 0, 0, 0] }], added: "connected", repair: "NotSaved", kept: [["disconnected"], whole], repaired: "connected", states: ["active"] });
    }), 120_000);
});
