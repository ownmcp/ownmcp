import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import * as BunServices from "@effect/platform-bun/BunServices";
import { SetupFailed } from "@ownmcp.dev/browser/errors";
import { type Candidate, InstalledChromes } from "@ownmcp.dev/browser/locator";
import { accountLayout, type ProcessTable, writeRecord } from "@ownmcp.dev/browser/profile";
import type { CatalogError } from "@ownmcp.dev/contracts/errors";
import { removedWith } from "@ownmcp.dev/mirror/credential";
import { makeEraser, mirrorClass } from "@ownmcp.dev/mirror/erase";
import { Deferred, Duration, Effect, Exit, Fiber, Layer, Result } from "effect";
import { budgetOf, writeOf } from "../../../packages/core/test/journal-store.ts";
import { scratch, until } from "../test/harness.ts";
import { fileCredentials, markerBody } from "../test/mirror-start.ts";
import { fixtureRecipe, fixtureRecipes, integration, platformAt, recipesFrom, runDaemon, testEndpoint } from "../test/platform-engine.ts";
import { connect, type Cut, cutting, type Engine, engineAt, foldersIn, inFenceFile, keysIn, personOf, prepareFor, type Seams, signedInAs, signIn, siteScope, storesIn } from "../test/saved-accounts.ts";
import { freshSelector, registryFile } from "./account-registry.ts";
import { layerCandidates } from "./candidates.ts";
import { layerChromeLease } from "./lease.ts";
import { mirrorLayout } from "./mirror-layout.ts";
import type { Prepared, Published } from "./saved-accounts.ts";

const child = path.join(import.meta.dir, "..", "test", "saved-accounts.ts");

const engines: Array<Engine> = [];

afterEach(async () => {
  for (const engine of engines.splice(0).reverse()) await engine.close();
});

const started = async (root: string, seams?: Seams) => {
  const engine = await engineAt(root, seams);
  engines.push(engine);
  return engine;
};

const eraserIn = async (root: string, engine: Engine, afterIntent?: () => Effect.Effect<void>) => {
  const mirror = await engine.mirror();
  if (mirror._tag !== "Started") throw new Error(`The mirror is ${mirror._tag}.`);
  const { directoryOf, fileOf } = mirrorLayout(root);
  return makeEraser({ handles: mirror.handles, fence: mirror.fence, storeOf: fileOf, directoryOf, removeCredential: removedWith(fileCredentials(root)), ...(afterIntent === undefined ? {} : { afterIntent }) });
};

const erased = async (root: string, engine: Engine, account: string) => {
  const outcomes = await engine.run((await eraserIn(root, engine)).erase(account, [mirrorClass]));
  expect(outcomes.map(({ name, _tag }) => [name, _tag])).toEqual([[mirrorClass, "Erased"]]);
};

const erasureCut = async (root: string, engine: Engine, account: string) => {
  const eraser = await eraserIn(root, engine, () => Effect.die(new Error("The process is gone.")));
  expect(Exit.isFailure(await engine.run(Effect.exit(eraser.erase(account, [mirrorClass]))))).toBe(true);
  expect((await engine.inFence((fence) => fence.pending)).map((row) => row.account)).toEqual([account]);
};

const rowOf = async (engine: Engine, account: string) => (await engine.known()).find((row) => row.account === account);

const connectionOf = async (engine: Engine, account: string) => (await rowOf(engine, account))?.held?.connection ?? 0;

const folderOf = async (engine: Engine, account: string) => (await engine.rows()).identities.find((held) => held.account === account)?.folder;

const failureOf = <A, E extends { readonly _tag: string }>(engine: Engine, effect: Effect.Effect<A, E>) => engine.run(Effect.map(Effect.result(effect), (result) => (Result.isFailure(result) ? result.failure._tag : result.success)));

const filesIn = (root: string) =>
  readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && !/-(?:wal|shm)$/.test(entry.name))
    .map((entry) => path.relative(root, path.join(entry.parentPath, entry.name)))
    .toSorted();

type World = { readonly b: string; readonly x: string | undefined; readonly number: number };

type Outcome = Published["_tag"] | "failed";

type Flow = { readonly name: string; readonly subject: string; readonly removedX: boolean; readonly erasedX: boolean; readonly repairs: boolean };

const flows: ReadonlyArray<Flow> = [
  { name: "a new person", subject: "bob", removedX: false, erasedX: false, repairs: false },
  { name: "the person of a removed account", subject: "ann", removedX: true, erasedX: false, repairs: false },
  { name: "the person of a removed account without messages", subject: "ann", removedX: true, erasedX: true, repairs: false },
  { name: "a repair of a removed account", subject: "ann", removedX: true, erasedX: false, repairs: true },
  { name: "a repair of a removed account without messages", subject: "ann", removedX: true, erasedX: true, repairs: true },
];

const worldOf = async (root: string, flow: Flow): Promise<World> => {
  const engine = await engineAt(root);
  const b = await connect(root, engine, "bea");
  const x = flow.removedX ? await connect(root, engine, "ann") : undefined;
  if (x !== undefined) await engine.disconnect(x);
  if (x !== undefined && flow.erasedX) await erased(root, engine, x);
  const world = { b, x, number: x === undefined ? 0 : await connectionOf(engine, x) };
  await engine.close();
  return world;
};

const worked = async (root: string, engine: Engine, { x, number }: World, { subject, repairs }: Flow): Promise<{ readonly outcome: Outcome; readonly prepared?: Prepared }> => {
  const { saved } = engine;
  const outcomeOf = (exit: Exit.Exit<Published, unknown>): Outcome => (Exit.isSuccess(exit) ? exit.value._tag : "failed");
  if (repairs) return { outcome: outcomeOf(await engine.run(Effect.exit<Published, unknown, never>(saved.confirm(x ?? "", number, "several")))) };
  const prepared = await engine.run(Effect.exit(saved.prepare(integration)));
  if (Exit.isFailure(prepared)) return { outcome: "failed" };
  signIn(root, prepared.value.folder, subject);
  return { outcome: outcomeOf(await engine.run(Effect.exit(saved.publish(prepared.value, personOf(subject), "several")))), prepared: prepared.value };
};

const openWithoutAccount = async (engine: Engine) => {
  if ((await engine.mirror())._tag !== "Started") return [];
  const connected = (await engine.known()).flatMap(({ account, held }) => (held !== undefined && held._tag !== "Disconnected" ? [account] : []));
  const { lifetimes } = await engine.rows();
  const open: Array<string> = [];
  for (const { account } of lifetimes) if (!connected.includes(account) && (await engine.messageIn(account)) !== "refused") open.push(`the store of ${account} opens without a connected account`);
  return open;
};

const brokenIn = async (root: string, engine: Engine, world: World, flow: Flow, { outcome, prepared }: Awaited<ReturnType<typeof worked>>) => {
  const broken: Array<string> = [];
  const wanted = (holds: boolean, text: string) => void (holds || broken.push(text));
  const accounts = await engine.known();
  const { identities, candidates, removals, lifetimes } = await engine.rows();
  const names = accounts.map(({ account }) => account).toSorted();
  for (const { account, held } of accounts) {
    const folder = identities.find((identity) => identity.account === account)?.folder;
    const connected = held !== undefined && held._tag !== "Disconnected";
    const subject = account === world.b ? "bea" : flow.subject;
    wanted(folder !== undefined && signedInAs(root, folder) === subject, `${subject} is not signed in in the folder of the account`);
    const message = connected ? await engine.messageIn(account) : "refused";
    const stored = account === world.b || (account === world.x && !flow.erasedX) ? markerBody(account) : "no message";
    wanted(!connected || message === stored, `the store of ${subject} answers ${message}`);
  }
  wanted(candidates.length === 0 && removals.length === 0, `${candidates.length} candidate rows and ${removals.length} removal rows are left`);
  const same = (what: string, left: ReadonlyArray<string>, right: ReadonlyArray<string>) => wanted(JSON.stringify(left.toSorted()) === JSON.stringify(right.toSorted()), `${what}: ${left.length} instead of ${right.length}`);
  same("identities", identities.map(({ account }) => account), names);
  same("lifetimes", lifetimes.map(({ account }) => account), names);
  same("folders", foldersIn(root), identities.map(({ folder }) => folder));
  const withStore = names.filter((account) => account !== world.x || !flow.erasedX || storesIn(root).includes(account));
  same("stores", storesIn(root), withStore);
  wanted(keysIn(root).every((account) => names.includes(account)), "a key without an account is left");
  const target = accounts.find(({ account }) => account === (world.x ?? prepared?.account));
  const connected = target?.held?._tag === "Active";
  wanted(outcome !== "Connected" || connected, "a publication that answered Connected is lost");
  wanted(outcome !== "Refused" || !connected, "a publication that answered Refused is there");
  if (world.x !== undefined) {
    const folder = identities.find(({ account }) => account === world.x)?.folder;
    wanted(target?.number === 2 && names.length === 2, "the removed account did not keep its place");
    wanted(folder === (connected && prepared !== undefined ? prepared.folder : world.x), "the removed account has the wrong folder");
  }
  wanted(identities.find(({ account }) => account === world.b)?.folder === world.b, "the other account has another folder");
  return broken;
};

const generator = (seed: number) => {
  let state = seed >>> 0;
  return (bound: number) => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    return Math.floor((state / 2 ** 32) * bound);
  };
};

const cuts: ReadonlyArray<Cut> = ["killBefore", "killAfter", "refuse", "unclearDone", "unclearVoid"];

const cutsOf = (point: string) => (point === "the registry" ? cuts : cuts.slice(0, point === "a transaction of the fence" ? 4 : 3));

const plansOver = (points: ReadonlyArray<string>, draw: (bound: number) => number) => {
  const plans: Array<ReadonlyMap<number, Cut>> = points.flatMap((point, at) => cutsOf(point).map((cut) => new Map([[at, cut]])));
  for (let more = 0; more < points.length; more++) {
    const at = draw(points.length);
    plans.push(new Map([[at, cuts[2 + draw(3)] ?? "refuse"], [at + 1 + draw(points.length - at + 2), cuts[draw(3)] ?? "refuse"]]));
  }
  return plans;
};

describe("an account that is being saved", () => {
  for (const [seed, flow] of flows.entries())
    test(`is there as a whole or not at all after a cut at every write and two cut starts: ${flow.name}`, async () => {
      const directory = scratch("saved-model");
      const base = path.join(directory, "base");
      const world = await worldOf(base, flow);
      const draw = generator(20_261_223 + seed);
      const broken = new Map<string, string>();
      const outcomes = new Set<Outcome>();
      const walked = async (at: number, plan: ReadonlyMap<number, Cut>) => {
        const root = path.join(directory, `${at}`);
        cpSync(base, root, { recursive: true });
        const trace: Array<string> = [];
        const running = async <A>(cut: ReadonlyMap<number, Cut>, use: (engine: Engine) => Promise<A>) => {
          const { seams, points, dead } = cutting(root, cut);
          const engine = await engineAt(root, seams);
          await engine.swept(dead);
          const answer = await use(engine);
          const open = await openWithoutAccount(engine);
          trace.push(`[${points.join(", ")}]`);
          await engine.close();
          for (const text of open) broken.set(text, trace.join(" > "));
          return { answer, dead: dead(), points };
        };
        const { answer, dead, points } = await running(plan, (engine) => worked(root, engine, world, flow));
        const seen = dead ? { ...answer, outcome: "failed" as const } : answer;
        outcomes.add(seen.outcome);
        for (const _ of ["first", "second"]) await running(at === 0 ? new Map() : new Map([[draw(6), cuts[draw(3)] ?? "refuse"]]), async () => undefined);
        const last = await engineAt(root);
        await last.swept();
        for (const text of await brokenIn(root, last, world, flow, seen)) broken.set(text, trace.join(" > "));
        await last.close();
        return points;
      };
      const points = await walked(0, new Map());
      const plans = plansOver(points, draw);
      for (const [at, plan] of plans.entries()) await walked(at + 1, plan);
      expect({ broken: [...broken], ends: outcomes.has("Connected") && outcomes.has("Refused") && outcomes.has("failed") }).toEqual({ broken: [], ends: true });
    }, 60_000);
});

const installedChrome: Candidate = { executable: process.execPath, channel: "stable", version: () => "999.0.0.0" };

const recipes = recipesFrom(fixtureRecipes);

const chromeLease = (root: string, table?: ProcessTable) => layerChromeLease(root, undefined, table).pipe(Layer.provide(Layer.mergeAll(recipes, layerCandidates, BunServices.layer)));

const people = { ann: "Ann of the site", label: "Ann at work" } as const;

const labelled = (root: string, account: string, label: string) => inFenceFile(root, `UPDATE identity SET label = '${label}' WHERE account = '${account}'`);

const labelOf = (root: string, account: string) => inFenceFile(root, `SELECT label FROM identity WHERE account = '${account}'`)[0]?.[0];

const killed = async (root: string, halt: "before" | "after") => {
  const spawned = Bun.spawn([process.execPath, child, root, halt], { stdout: "pipe", stderr: "pipe" });
  const [stdout, code] = await Promise.all([new Response(spawned.stdout).text(), spawned.exited]);
  expect({ stdout, killed: code !== 0 }).toEqual({ stdout: `killed ${halt} the registry\n`, killed: true });
};

const failingFence = (root: string) => {
  let failing = false;
  const seams: Seams = {
    fixture: {
      commit: (file) => (failing && file === mirrorLayout(root).fence ? "before" : undefined),
    },
    registry: (held) => ({ ...held, connect: () => Effect.sync(() => ((failing = true), { _tag: "Void", reason: "limit" } as const)) }),
  };
  return { seams, heal: () => void (failing = false) };
};

describe("a process that ends while it saves a new account", () => {
  test("leaves no trace before the registry holds it, and a connected account with an open store after", async () => {
    const [before, after] = [scratch("saved-kill-before"), scratch("saved-kill-after")];
    await killed(before, "before");
    await killed(after, "after");
    expect([foldersIn(before).length, storesIn(before).length, keysIn(before).length]).toEqual([1, 1, 1]);
    const [gone, there] = [await started(before), await started(after)];
    await gone.swept();
    const [account] = await there.known();
    if (account === undefined) throw new Error("The account is lost.");
    await there.store(account.account);
    expect({
      gone: { known: await gone.known(), rows: await gone.rows(), files: [foldersIn(before), storesIn(before), keysIn(before)] },
      there: { connection: account.held?.connection, message: await there.messageIn(account.account), signedIn: signedInAs(after, account.account), left: (await there.rows()).candidates },
    }).toEqual({
      gone: { known: [], rows: { identities: [], candidates: [], removals: [], lifetimes: [] }, files: [[], [], []] },
      there: { connection: 1, message: markerBody(account.account), signedIn: "bob", left: [] },
    });
  });
});

describe("a registry that cannot be read", () => {
  test("leaves every row, folder and store beside a cut publication as it was", async () => {
    const root = scratch("saved-unread");
    const engine = await started(root);
    const x = await connect(root, engine, "ann");
    await engine.disconnect(x);
    const prepared = await prepareFor(root, engine, "ann");
    await engine.inFence((fence) => fence.rejoined(prepared.attempt, x, 2, siteScope));
    const before = await engine.rows();
    await engine.close();
    writeFileSync(registryFile(root), "no registry, ".repeat(400));
    const files = filesIn(root);
    const again = await started(root);
    const settled = await again.settle(x);
    const after = await again.rows();
    await again.close();
    expect({ settled, after, files: filesIn(root) }).toEqual({ settled: "StoreRefused", after: before, files });
  });

  test("opens no store at the start, and the next start that reads it opens the store of the account", async () => {
    const root = scratch("saved-unopened");
    const engine = await started(root);
    const account = await connect(root, engine, "ann");
    await engine.close();
    const kept = readFileSync(registryFile(root));
    const opens = async () => {
      const files = new Set<string>();
      const again = await started(root, { fixture: { executed: (file) => void files.add(file) } });
      await again.close();
      return files.has(mirrorLayout(root).fileOf(account, "g1"));
    };
    writeFileSync(registryFile(root), "no registry, ".repeat(400));
    const unread = await opens();
    writeFileSync(registryFile(root), kept);
    expect({ unread, read: await opens() }).toEqual({ unread: false, read: true });
  });

  test("ends the preparation of an account with StoreRefused before a store exists", async () => {
    const root = scratch("saved-unmade");
    mkdirSync(registryFile(root));
    const engine = await started(root);
    expect({ failure: await failureOf(engine, engine.saved.prepare(integration)), fence: existsSync(path.dirname(mirrorLayout(root).fence)) }).toEqual({ failure: "StoreRefused", fence: false });
  });

  test("ends a publication with OutcomeUnknown when the answer of the registry is lost, and keeps its row until the registry can tell", async () => {
    const root = scratch("saved-lost");
    let lost = false;
    const engine = await started(root, {
      registry: (held) => ({
        ...held,
        known: Effect.suspend(() => (lost ? Effect.fail<CatalogError>({ _tag: "StoreRefused" }) : held.known)),
        enrol: (...given) => Effect.map(held.enrol(...given), () => ((lost = true), { _tag: "Unclear" } as const)),
      }),
    });
    const prepared = await prepareFor(root, engine, "bob");
    const failure = await failureOf(engine, engine.saved.publish(prepared, personOf("bob"), "several"));
    const kept = (await engine.rows()).candidates.map(({ account, number }) => ({ account, number }));
    lost = false;
    await engine.settle(prepared.account);
    expect({ failure, kept, status: await engine.statusOf(prepared.account), left: (await engine.rows()).candidates }).toEqual({ failure: "OutcomeUnknown", kept: [{ account: prepared.account, number: 0 }], status: "ready", left: [] });
  });

  test("ends it with OutcomeUnknown when the answer is lost and a newer version has changed the account", async () => {
    const root = scratch("saved-newer");
    let lost = false;
    const engine = await started(root, {
      registry: (held) => ({
        ...held,
        known: Effect.map(held.known, (rows) => (lost ? rows.map((row) => ({ ...row, held: undefined })) : rows)),
        enrol: (...given) => Effect.map(held.enrol(...given), () => ((lost = true), { _tag: "Unclear" } as const)),
      }),
    });
    expect(await failureOf(engine, engine.saved.publish(await prepareFor(root, engine, "bob"), personOf("bob"), "several"))).toBe("OutcomeUnknown");
  });
});

describe("a repair whose account is connected, but whose store opens late", () => {
  const openedLate = async (label: string, between: (engine: Engine, account: string) => Promise<void>, retry?: Duration.Duration) => {
    const root = scratch(label);
    let isLate = false;
    const engine = await started(root, { ...(retry === undefined ? {} : { retry }), stores: (held) => ({ ...held, connect: (...given) => (isLate ? Effect.fail<CatalogError>({ _tag: "StoreLocked" }) : held.connect(...given)) }) });
    const account = await connect(root, engine, "ann");
    await engine.disconnect(account);
    isLate = true;
    const { _tag: answer } = await engine.run(engine.saved.confirm(account, 2, "several"));
    const early = await engine.statusOf(account);
    isLate = false;
    await between(engine, account);
    if (retry === undefined) await engine.settle(account);
    return { answer, early: early === "ready", ready: (await engine.statusOf(account)) === "ready" };
  };

  test("is connected, and the store opens with the next turn of the account", async () => {
    expect(await openedLate("saved-late", async () => {})).toEqual({ answer: "Connected", early: false, ready: true });
  });

  test("is connected, and the store opens by itself after a pause", async () => {
    const opens = (engine: Engine, account: string) => until(async () => (await engine.statusOf(account)) === "ready", 5_000, "The open store");
    expect(await openedLate("saved-late-alone", opens, Duration.millis(200))).toEqual({ answer: "Connected", early: false, ready: true });
  });

  test("does not open the store of an account that was disconnected meanwhile", async () => {
    expect(await openedLate("saved-late-gone", async (engine, account) => {
      await engine.disconnect(account);
    })).toEqual({ answer: "Connected", early: false, ready: false });
  });
});

describe("a publication that the registry refused", () => {
  test("gives a removed account its former folder at the next settle, so a later connection number proves nothing", async () => {
    const root = scratch("saved-refused");
    const { seams, heal } = failingFence(root);
    const engine = await started(root);
    const x = await connect(root, engine, "ann");
    await engine.disconnect(x);
    await engine.close();
    const failing = await started(root, seams);
    const prepared = await prepareFor(root, failing, "ann");
    const answer = await failing.publish(prepared, "ann");
    const moved = await folderOf(failing, x);
    heal();
    await failing.settle(x);
    await failing.disconnect(x);
    await failing.close();
    const db = new Database(registryFile(root));
    db.exec("UPDATE account SET connection = connection + 2");
    db.close();
    const later = await started(root);
    await later.swept();
    expect({ answer, moved, folder: await folderOf(later, x), folders: foldersIn(root), signedIn: signedInAs(root, x) }).toEqual({ answer: { _tag: "Refused", reason: "limit" }, moved: prepared.folder, folder: x, folders: [x], signedIn: "ann" });
  });

  test("is taken back before the work of the next turn runs, a later turn waits for that work, and the work does not run while the registry cannot be read", async () => {
    const root = scratch("saved-turn-work");
    let unread = false;
    let failing = false;
    const engine = await started(root, {
      fixture: { commit: (file) => (failing && file === mirrorLayout(root).fence ? "before" : undefined) },
      registry: (held) => ({
        ...held,
        known: Effect.suspend(() => (unread ? Effect.fail<CatalogError>({ _tag: "StoreRefused" }) : held.known)),
        connect: () => Effect.sync(() => ((failing = true), { _tag: "Void", reason: "limit" } as const)),
      }),
    });
    const x = await connect(root, engine, "ann");
    await engine.disconnect(x);
    const prepared = await prepareFor(root, engine, "ann");
    await engine.publish(prepared, "ann");
    failing = false;
    const order: Array<string> = [];
    const work = Effect.promise(async () => {
      order.push((await folderOf(engine, x)) === x ? "work after the rule" : "work before the rule");
      await Bun.sleep(50);
      order.push("work ended");
    });
    unread = true;
    const refused = await failureOf(engine, engine.saved.inSettledTurn(x, work));
    const early = [...order];
    unread = false;
    const turn = engine.run(engine.saved.inSettledTurn(x, work));
    await Bun.sleep(10);
    await engine.run(engine.turns.inTurn(x, Effect.sync(() => order.push("next turn"))));
    await turn;
    expect({ refused, early, order }).toEqual({ refused: "StoreRefused", early: [], order: ["work after the rule", "work ended", "next turn"] });
  });

  test("names the reason and leaves nothing of the sign-in", async () => {
    const root = scratch("saved-limit");
    const engine = await started(root);
    const first = await connect(root, engine, "ann");
    const answer = await engine.publish(await prepareFor(root, engine, "bob"), "bob", "one");
    expect({ answer, folders: foldersIn(root), stores: storesIn(root), keys: keysIn(root), known: (await engine.known()).length }).toEqual({ answer: { _tag: "Refused", reason: "limit" }, folders: [first], stores: [first], keys: [first], known: 1 });
  });
});

describe("two sign-ins at the same time", () => {
  test("a publication touches no row, folder or store of a sign-in that still waits for its person", async () => {
    const root = scratch("saved-waiting");
    const engine = await started(root);
    const waiting = await prepareFor(root, engine, "nobody yet");
    const account = await connect(root, engine, "bob");
    await engine.disconnect(account);
    await engine.publish(await prepareFor(root, engine, "bob"), "bob");
    const { candidates } = await engine.rows();
    expect({ rows: candidates.map(({ attempt, account: named }) => [attempt, named]), signedIn: signedInAs(root, waiting.folder), store: storesIn(root).includes(waiting.folder), key: keysIn(root).includes(waiting.folder) }).toEqual({
      rows: [[waiting.attempt, null]],
      signedIn: "nobody yet",
      store: true,
      key: true,
    });
    expect((await engine.publish(waiting, "cat"))._tag).toBe("Connected");
  });

  test("the second publication for an account starts after the first has ended, and one for another account does not wait", async () => {
    const root = scratch("saved-turns");
    const [reached, release] = [Effect.runSync(Deferred.make<void>()), Effect.runSync(Deferred.make<void>())];
    let connects = 0;
    const engine = await started(root, {
      registry: (held) => ({
        ...held,
        connect: (...given) =>
          Effect.suspend(() => {
            connects += 1;
            return connects > 1 ? held.connect(...given) : Effect.andThen(Effect.andThen(Deferred.succeed(reached, undefined), Deferred.await(release)), held.connect(...given));
          }),
      }),
    });
    const x = await connect(root, engine, "ann");
    await engine.disconnect(x);
    const [first, second, other] = [await prepareFor(root, engine, "ann"), await prepareFor(root, engine, "ann"), await prepareFor(root, engine, "bob")];
    const one = engine.publish(first, "ann");
    await engine.run(Deferred.await(reached));
    const two = engine.publish(second, "ann");
    const beside = await engine.publish(other, "bob");
    const during = { connects, row: (await engine.rows()).candidates.find(({ attempt }) => attempt === second.attempt)?.account };
    await engine.run(Deferred.succeed(release, undefined));
    expect({ beside: beside._tag, during, one: await one, two: await two }).toEqual({ beside: "Connected", during: { connects: 1, row: null }, one: { _tag: "Connected", account: x, connection: 3 }, two: { _tag: "AlreadyConnected", account: x } });
  });

  test("one new person in two windows becomes one account", async () => {
    const root = scratch("saved-twice");
    const engine = await started(root);
    const [first, second] = [await prepareFor(root, engine, "ann"), await prepareFor(root, engine, "ann")];
    const answers = await Promise.all([engine.publish(first, "ann"), engine.publish(second, "ann")]);
    expect({ answers: answers.map(({ _tag }) => _tag).toSorted(), known: (await engine.known()).length, accounts: new Set(answers.map((answer) => ("account" in answer ? answer.account : ""))).size }).toEqual({ answers: ["AlreadyConnected", "Connected"], known: 1, accounts: 1 });
  });
});

describe("a key service that is locked at the start", () => {
  test("lets a cut publication be finished before the first store opens", async () => {
    const root = scratch("saved-locked");
    await killed(root, "after");
    const [account = ""] = storesIn(root);
    const { fileOf } = mirrorLayout(root);
    let locked = true;
    const cutRows = () => inFenceFile(root, "SELECT count(*) FROM candidate")[0]?.[0];
    const atOpen: Array<unknown> = [];
    const engine = await started(root, {
      fixture: {
        unavailable: () => locked,
        afterOpen: (file) => {
          if (file === fileOf(account, "g1")) atOpen.push(cutRows());
        },
      },
    });
    const before = { status: await engine.statusOf(account), left: cutRows() };
    locked = false;
    await engine.run(engine.stores.ensure);
    await engine.messageIn(account);
    expect({ before, atOpen, status: await engine.statusOf(account) }).toEqual({ before: { status: "unavailable", left: 1 }, atOpen: [0, 0], status: "ready" });
  });
});

describe("the person of a removed account", () => {
  test("has a closed store in the same run and after the next start, and an open one with its messages after the return", async () => {
    const root = scratch("saved-left");
    const engine = await started(root);
    const account = await connect(root, engine, "ann");
    const open = await engine.statusOf(account);
    await engine.disconnect(account);
    const left = [await engine.statusOf(account), await engine.messageIn(account)];
    await engine.close();
    const again = await started(root);
    const later = [await again.statusOf(account), await again.messageIn(account)];
    const back = await again.run(again.saved.confirm(account, 2, "several"));
    expect({ open, left, later, back: back._tag, message: await again.messageIn(account) }).toEqual({ open: "ready", left: ["closed", "refused"], later: ["closed", "refused"], back: "Connected", message: markerBody(account) });
  });

  const removedX = async (root: string) => {
    const engine = await started(root);
    const [x, b] = [await connect(root, engine, "ann"), await connect(root, engine, "bea")];
    await engine.disconnect(x);
    return { engine, x, b };
  };

  test("gets the account back with its selector, number, label and messages, in one folder", async () => {
    const root = scratch("saved-return");
    const { engine, x, b } = await removedX(root);
    await engine.close();
    labelled(root, x, people.label);
    const again = await started(root);
    const before = await rowOf(again, x);
    const prepared = await prepareFor(root, again, "ann");
    const answer = await again.publish(prepared, "ann");
    const after = await rowOf(again, x);
    const seen = { message: await again.messageIn(x), folder: await folderOf(again, x), folders: foldersIn(root).toSorted(), signedIn: signedInAs(root, prepared.folder), other: signedInAs(root, b), stores: storesIn(root), left: (await again.rows()).removals };
    await again.close();
    expect({ answer, number: after?.number, seen, label: labelOf(root, x) }).toEqual({
      answer: { _tag: "Connected", account: x, connection: 3 },
      number: before?.number,
      seen: { message: markerBody(x), folder: prepared.folder, folders: [b, prepared.folder].toSorted(), signedIn: "ann", other: "bea", stores: [b, x].toSorted(), left: [] },
      label: people.label,
    });
  });

  test("gets an empty store when the messages of the account were deleted, also when the engine ends right after the registry holds it", async () => {
    const root = scratch("saved-emptied");
    const { engine, x } = await removedX(root);
    await erased(root, engine, x);
    await engine.close();
    const cut = await started(root, { registry: (held) => ({ ...held, connect: (...given) => Effect.andThen(held.connect(...given), Effect.die(new Error("The process is gone."))) }) });
    const prepared = await prepareFor(root, cut, "ann");
    await cut.run(Effect.exit(cut.saved.publish(prepared, personOf("ann"), "several")));
    await cut.close();
    const again = await started(root);
    const empty = await again.messageIn(x);
    await again.store(x);
    expect({ empty, stored: await again.messageIn(x) }).toEqual({ empty: "no message", stored: markerBody(x) });
  });

  test.each(["in the run", "by the next start"] as const)("comes back to an empty store of a new generation after a deletion of its messages that was ended %s", async (ending) => {
    const root = scratch("saved-erased");
    const { engine, x } = await removedX(root);
    if (ending === "in the run") await erased(root, engine, x);
    else {
      await erasureCut(root, engine, x);
      await engine.close();
    }
    const again = ending === "in the run" ? engine : await started(root);
    const open = await again.inFence((fence) => fence.pending);
    const answer = await again.publish(await prepareFor(root, again, "ann"), "ann");
    const empty = await again.messageIn(x);
    await again.store(x);
    const renewed = (await again.rows()).lifetimes.find(({ account }) => account === x)?.generation !== "g1";
    expect({ open, answer, empty, stored: await again.messageIn(x), renewed }).toEqual({ open: [], answer: { _tag: "Connected", account: x, connection: 3 }, empty: "no message", stored: markerBody(x), renewed: true });
  });

  test.each(["a sign-in", "a repair"] as const)("waits with StoreLocked while its messages are being deleted, writes nothing, and the same attempt connects afterwards: %s", async (kind) => {
    const root = scratch("saved-deleting");
    const { engine, x } = await removedX(root);
    const prepared = await prepareFor(root, engine, "ann");
    const { saved } = engine;
    const attempt = () => failureOf<Published, CatalogError>(engine, kind === "a repair" ? saved.confirm(x, 2, "several") : saved.publish(prepared, personOf("ann"), "several"));
    await erasureCut(root, engine, x);
    const state = async () => ({ known: await engine.known(), rows: await engine.rows(), files: filesIn(root) });
    const before = await state();
    const answer = await attempt();
    const after = await state();
    await engine.run((await eraserIn(root, engine)).recovered);
    const later = await attempt();
    expect({ answer, after, later, message: await engine.messageIn(x) }).toEqual({ answer: "StoreLocked", after: before, later: { _tag: "Connected", account: x, connection: 3 }, message: "no message" });
  });

  test("keeps a closed store closed at the opening of the fence while its messages are being deleted", async () => {
    const root = scratch("saved-aligned");
    const engine = await started(root);
    const [x, b] = [await connect(root, engine, "ann"), await connect(root, engine, "bea")];
    const states = await engine.inFence((fence) =>
      Effect.gen(function* () {
        for (const account of [x, b]) yield* fence.fenced(account, 1);
        yield* fence.intended(x, "g0", [mirrorClass]);
        yield* fence.aligned(new Set([x, b]), () => true);
        return new Map((yield* fence.lifetimes).map(({ account, state }) => [account, state]));
      }),
    );
    expect({ x: states.get(x), b: states.get(b) }).toEqual({ x: "fenced", b: "open" });
  });

  test("gets the connection number that the registry holds when the answer to its publication is lost", async () => {
    const root = scratch("saved-number");
    const { engine, x } = await removedX(root);
    await engine.close();
    const again = await started(root, {
      registry: (held) => ({
        ...held,
        connect: (account, connection, limit) => Effect.as(Effect.andThen(held.connect(account, connection, limit), held.connect(account, connection + 1, limit)), { _tag: "Unclear" } as const),
      }),
    });
    const answer = await again.publish(await prepareFor(root, again, "ann"), "ann");
    expect({ answer, held: await connectionOf(again, x) }).toEqual({ answer: { _tag: "Connected", account: x, connection: 4 }, held: 4 });
  });

  test("learns that the keyring is locked, and gets the account back after the unlock without a restart", async () => {
    const root = scratch("saved-named-lock");
    const { engine, x } = await removedX(root);
    await engine.close();
    let locked = true;
    const again = await started(root, { fixture: { unavailable: () => locked, cause: "ItemLocked" } });
    const confirm = () => again.run(Effect.result(again.saved.confirm(x, 2, "several")));
    const whileLocked = await confirm();
    locked = false;
    expect({ whileLocked, unlocked: await confirm(), message: await again.messageIn(x) }).toEqual({
      whileLocked: Result.fail({ _tag: "StoreLocked", keyringLocked: true }),
      unlocked: Result.succeed({ _tag: "Connected", account: x, connection: 3 }),
      message: markerBody(x),
    });
  });

  test("is connected although the store does not open, and the store opens with the next turn", async () => {
    const root = scratch("saved-unopened");
    const { engine, x } = await removedX(root);
    await engine.close();
    let refuses = true;
    const again = await started(root, { stores: (held) => ({ ...held, connect: (...given) => (refuses ? Effect.fail({ _tag: "StoreLocked" }) : held.connect(...given)) }) });
    const prepared = await prepareFor(root, again, "ann");
    const { _tag: answer } = await again.publish(prepared, "ann");
    const between = { state: (await rowOf(again, x))?.held?._tag, folder: await folderOf(again, x) };
    refuses = false;
    await again.settle(x);
    expect({ answer, between, message: await again.messageIn(x), folders: foldersIn(root).includes(x) }).toEqual({ answer: "Connected", between: { state: "Active", folder: prepared.folder }, message: markerBody(x), folders: false });
  });

  test("a repair with an old connection number changes nothing in both stores", async () => {
    const root = scratch("saved-old-number");
    const { engine, x } = await removedX(root);
    const before = { known: await engine.known(), rows: await engine.rows() };
    const answer = await engine.run(engine.saved.confirm(x, 1, "several"));
    const after = { known: await engine.known(), rows: await engine.rows() };
    const current = await engine.run(engine.saved.confirm(x, 2, "several"));
    expect({ answer, after, current, message: await engine.messageIn(x) }).toEqual({ answer: { _tag: "Refused", reason: "number" }, after: before, current: { _tag: "Connected", account: x, connection: 3 }, message: markerBody(x) });
  });

  test("a repair stands although the new way to recognize its person could not be stored, and the reason is logged without that person", async () => {
    const root = scratch("saved-reproven");
    let failing = false;
    const engine = await started(root, {
      fixture: {
        executed: (_, statement) => {
          if (failing && statement.startsWith("UPDATE identity SET scope")) throw new Error("The write of the fence failed.");
        },
      },
    });
    const x = await connect(root, engine, "ann");
    const scopeOf = () => inFenceFile(root, `SELECT scope FROM identity WHERE account = '${x}'`);
    const before = scopeOf();
    const person = { ...personOf("ann"), scope: { ...siteScope, probe: "another probe of the site" } };
    failing = true;
    const answer = await engine.run(engine.saved.confirm(x, 1, "several", person));
    const kept = scopeOf();
    failing = false;
    await engine.run(engine.saved.confirm(x, 2, "several", person));
    const lines = engine.logs.filter((line) => line.startsWith("The way to recognize the person"));
    expect({ answer, kept, renewed: JSON.stringify(scopeOf()).includes("another probe"), logged: lines.length, named: lines.some((line) => line.includes("ann")) }).toEqual({ answer: { _tag: "Connected", account: x, connection: 2 }, kept: before, renewed: true, logged: 1, named: false });
  });

  test("learns which account is connected already, and nothing is written until the sign-in is abandoned", async () => {
    const root = scratch("saved-already");
    const engine = await started(root);
    const x = await connect(root, engine, "ann");
    const prepared = await prepareFor(root, engine, "ann");
    const before = { known: await engine.known(), rows: await engine.rows() };
    const answer = await engine.publish(prepared, "ann");
    const after = { known: await engine.known(), rows: await engine.rows() };
    await engine.run(engine.saved.abandon(prepared.attempt));
    expect({ answer, after, folders: foldersIn(root), stores: storesIn(root), keys: keysIn(root), message: await engine.messageIn(x) }).toEqual({ answer: { _tag: "AlreadyConnected", account: x }, after: before, folders: [x], stores: [x], keys: [x], message: markerBody(x) });
  });
});

const removalLeft = "z".repeat(13);

const withRemoval = async (row: (account: string) => string) => {
  const root = scratch("saved-guarded");
  const engine = await started(root);
  const account = await connect(root, engine, "ann");
  await engine.close();
  inFenceFile(root, `INSERT INTO removal (folder, account, store, generation) VALUES ${row(account)}, ('${removalLeft}', NULL, NULL, NULL)`);
  signIn(root, removalLeft, "nobody");
  const again = await started(root);
  for (const deadline = Date.now() + 5_000; (await again.rows()).removals.some(({ folder }) => folder === removalLeft) && Date.now() < deadline; ) await Bun.sleep(5);
  expect(foldersIn(root)).not.toContain(removalLeft);
  return { root, account, engine: again };
};

const handedOver = async (root: string) => {
  const engine = await started(root);
  const { attempt, folder } = await prepareFor(root, engine, "ann");
  await engine.inFence((fence) => fence.abandoned(attempt));
  await engine.close();
  return folder;
};

const leftoverGoneBeside = async () => {
  const root = scratch("saved-beside");
  await handedOver(root);
  await started(root);
  for (const deadline = Date.now() + 50_000; foldersIn(root).length > 0; await Bun.sleep(5)) if (Date.now() > deadline) throw new Error("The engine beside it removed nothing within 50 s.");
};

describe("a new account of a site with deleted ones", () => {
  const { origin } = writeOf();
  const until = Date.now() + 3_600_000;
  const rowIn = async (engine: Engine, site: string, ...events: ReadonlyArray<"Disconnect" | "Forget" | "Erase">) => {
    const account = freshSelector();
    await engine.run(engine.registry.enrol(account, site, "several"));
    for (const _tag of events) await engine.run(engine.registry.apply(account, { _tag }));
    return account;
  };
  const spend = (engine: Engine, account: string, requests: number) => engine.journal((journal) => journal.admit(budgetOf(), writeOf({ account, requests, identity: account })));
  const seenBy = (engine: Engine, account: string) =>
    engine.journal((journal) =>
      Effect.map(Effect.all([journal.balances(account, budgetOf(), { class: "message", route: "send" }), Effect.result(journal.cooled(account, origin))]), ([{ day }, cooled]) => ({ spent: day.spent, held: Result.isFailure(cooled) })),
    );

  test("counts what the deleted ones have spent and waits as long as they had to, also after one whose last files are still there or that the registry still calls disconnected, and leaves out every other account", async () => {
    const root = scratch("saved-limits");
    const engine = await started(root);
    await engine.run(engine.saved.prepare(integration));
    const deleted = await rowIn(engine, integration, "Disconnect", "Erase");
    const deleting = await rowIn(engine, integration, "Disconnect", "Forget");
    const forgotten = await rowIn(engine, integration, "Disconnect");
    const disconnected = await connect(root, engine, "cat");
    await engine.run(engine.registry.apply(disconnected, { _tag: "Disconnect" }));
    const others = [await rowIn(engine, integration), disconnected, await rowIn(engine, "other-site", "Disconnect", "Erase")];
    await spend(engine, deleted, 3);
    await spend(engine, deleting, 2);
    await spend(engine, forgotten, 1);
    for (const account of others) await spend(engine, account, 7);
    await engine.journal((journal) => journal.coolDown(deleted, origin, { until, untilOrigin: "provider" }));
    const first = await connect(root, engine, "ann");
    const second = await connect(root, engine, "bob");
    expect({ first: await seenBy(engine, first), second: (await seenBy(engine, second)).spent }).toEqual({ first: { spent: 6, held: true }, second: 0 });
  });

  test("passes them by when a disconnected account comes back, which keeps exactly its own count", async () => {
    const root = scratch("saved-limits-back");
    const engine = await started(root);
    const ann = await connect(root, engine, "ann");
    await spend(engine, ann, 2);
    await engine.run(engine.registry.apply(ann, { _tag: "Disconnect" }));
    await spend(engine, await rowIn(engine, integration, "Disconnect", "Erase"), 3);
    const back = await connect(root, engine, "ann");
    expect({ back, spent: (await seenBy(engine, back)).spent, bob: (await seenBy(engine, await connect(root, engine, "bob"))).spent }).toEqual({ back: ann, spent: 2, bob: 3 });
  });

  test("leaves the count of an account that was deleted during its sign-in to the next new one", async () => {
    const root = scratch("saved-limits-between");
    let late: string | undefined;
    const engine = await started(root, {
      registry: (held) => ({ ...held, enrol: (...given) => Effect.tap(held.enrol(...given), () => (late === undefined || given[0] === late ? Effect.void : Effect.orDie(Effect.andThen(held.apply(late, { _tag: "Disconnect" }), held.apply(late, { _tag: "Erase" }))))) }),
    });
    await engine.run(engine.saved.prepare(integration));
    await spend(engine, await rowIn(engine, integration, "Disconnect", "Erase"), 3);
    const leaving = await rowIn(engine, integration);
    await spend(engine, leaving, 4);
    late = leaving;
    const first = await seenBy(engine, await connect(root, engine, "ann"));
    late = undefined;
    expect({ first: first.spent, next: (await seenBy(engine, await connect(root, engine, "bob"))).spent }).toEqual({ first: 3, next: 4 });
  });

  test("counts them too when a sign-in before it was refused", async () => {
    const root = scratch("saved-limits-refused");
    const engine = await started(root);
    await connect(root, engine, "ann");
    await spend(engine, await rowIn(engine, integration, "Disconnect", "Erase"), 3);
    const refused = await engine.publish(await prepareFor(root, engine, "bob"), "bob", "one");
    expect({ refused, bob: (await seenBy(engine, await connect(root, engine, "bob"))).spent }).toEqual({ refused: { _tag: "Refused", reason: "limit" }, bob: 3 });
  });

  test("never counts less when the engine ends right after the registry holds it", async () => {
    const root = scratch("saved-limits-cut");
    let dying = false;
    const cut = await started(root, { registry: (held) => ({ ...held, enrol: (...given) => Effect.tap(held.enrol(...given), () => (dying ? Effect.die(new Error("The process is gone.")) : Effect.void)) }) });
    await cut.run(cut.saved.prepare(integration));
    await spend(cut, await rowIn(cut, integration, "Disconnect", "Erase"), 3);
    const prepared = await prepareFor(root, cut, "ann");
    dying = true;
    await cut.run(Effect.exit(cut.saved.publish(prepared, personOf("ann"), "several")));
    await cut.close();
    const again = await started(root);
    await again.settle(prepared.folder);
    expect(await seenBy(again, prepared.folder)).toEqual({ spent: 3, held: false });
  });
});

describe("a folder that is to be removed", () => {
  test("stays when it belongs to a connected account", async () => {
    const root = scratch("saved-named");
    const engine = await started(root);
    const account = await connect(root, engine, "ann");
    await engine.close();
    inFenceFile(root, `INSERT INTO removal (folder, account, store, generation) VALUES ('${account}', NULL, '${account}', 'g1'), ('gone', NULL, NULL, NULL)`);
    signIn(root, "gone", "nobody");
    const again = await started(root);
    for (const deadline = Date.now() + 5_000; foldersIn(root).includes("gone") && Date.now() < deadline; ) await Bun.sleep(5);
    expect({ folders: foldersIn(root), signedIn: signedInAs(root, account), message: await again.messageIn(account), refused: await again.inFence((fence) => fence.removable(account)) }).toEqual({ folders: [account], signedIn: "ann", message: markerBody(account), refused: undefined });
  });

  test("stays while an account uses the folder, although the store beside it is free", async () => {
    const { root, account, engine } = await withRemoval((held) => `('${held}', NULL, 'free', 'g1')`);
    expect({ refused: await engine.inFence((fence) => fence.removable(account)), folders: foldersIn(root), signedIn: signedInAs(root, account), left: (await engine.rows()).removals.map(({ folder }) => folder) }).toEqual({ refused: undefined, folders: [account], signedIn: "ann", left: [account] });
  });

  test("stays with its store and key while an account uses the store, although the folder is free", async () => {
    const { root, account, engine } = await withRemoval((held) => `('free', NULL, '${held}', 'g1')`);
    expect({ refused: await engine.inFence((fence) => fence.removable("free")), stores: storesIn(root), keys: keysIn(root), message: await engine.messageIn(account), left: (await engine.rows()).removals.map(({ folder }) => folder) }).toEqual({ refused: undefined, stores: [account], keys: [account], message: markerBody(account), left: ["free"] });
  });

  test("stays with its store, key and row while the registry cannot be read", async () => {
    const root = scratch("saved-unswept");
    const folder = await handedOver(root);
    writeFileSync(registryFile(root), "no registry, ".repeat(400));
    const engine = await started(root);
    await leftoverGoneBeside();
    expect({ folders: foldersIn(root), stores: storesIn(root), keys: keysIn(root), left: (await engine.rows()).removals.map((row) => row.folder) }).toEqual({ folders: [folder], stores: [folder], keys: [folder], left: [folder] });
  });

  test("goes in the same run once a key service opens that was locked at the start", async () => {
    const root = scratch("saved-late-sweep");
    const folder = await handedOver(root);
    let locked = true;
    const engine = await started(root, { fixture: { unavailable: () => locked } });
    await leftoverGoneBeside();
    const before = foldersIn(root);
    locked = false;
    await engine.run(engine.stores.ensure);
    await engine.swept();
    expect({ before, folders: foldersIn(root), stores: storesIn(root), keys: keysIn(root), left: (await engine.rows()).removals }).toEqual({ before: [folder], folders: [], stores: [], keys: [], left: [] });
  });
});

describe("the engine that is installed", () => {
  test("removes at its next start what a kill left of a sign-in", async () => {
    const root = scratch("saved-daemon");
    await killed(root, "before");
    const before = [foldersIn(root).length, storesIn(root).length, keysIn(root).length];
    const engine = runDaemon(platformAt(root).place, testEndpoint(scratch("saved-daemon-endpoint")));
    await engine.announced;
    try {
      for (const deadline = Date.now() + 10_000; foldersIn(root).length + storesIn(root).length + keysIn(root).length > 0 && Date.now() < deadline; ) await Bun.sleep(10);
      expect({ before, after: [foldersIn(root), storesIn(root), keysIn(root)] }).toEqual({ before: [1, 1, 1], after: [[], [], []] });
    } finally {
      await engine.stop();
    }
  });
});

describe("the stores at a start", () => {
  test("a store that was open while its account was removed is closed", async () => {
    const root = scratch("saved-closing");
    const engine = await started(root);
    const x = await connect(root, engine, "ann");
    await engine.run(engine.registry.apply(x, { _tag: "Disconnect" }));
    const before = (await engine.rows()).lifetimes.map(({ state }) => state);
    await engine.close();
    const again = await started(root);
    expect({ before, after: (await again.rows()).lifetimes.map(({ state }) => state), message: await again.messageIn(x) }).toEqual({ before: ["open"], after: ["fenced"], message: "refused" });
  });

  test("a closed store of a connected account stays closed while its file is missing, and the other stores open", async () => {
    const root = scratch("saved-missing");
    const engine = await started(root);
    const [x, b] = [await connect(root, engine, "ann"), await connect(root, engine, "bea")];
    await engine.inFence((fence) => fence.fenced(x, 1));
    await engine.close();
    rmSync(mirrorLayout(root).directoryOf(x), { recursive: true });
    const again = await started(root);
    expect({ state: (await again.rows()).lifetimes.find(({ account }) => account === x)?.state, status: await again.statusOf(x), other: await again.messageIn(b) }).toEqual({ state: "fenced", status: "closed", other: markerBody(b) });
  });
});

describe("a caller that goes away", () => {
  test("leaves a whole account when it goes before the registry has answered", async () => {
    const root = scratch("saved-gone-caller");
    const [reached, release] = [Effect.runSync(Deferred.make<void>()), Effect.runSync(Deferred.make<void>())];
    const engine = await started(root, { registry: (held) => ({ ...held, enrol: (...given) => Effect.andThen(Effect.andThen(Deferred.succeed(reached, undefined), Deferred.await(release)), held.enrol(...given)) }) });
    const prepared = await prepareFor(root, engine, "ann");
    await engine.run(
      Effect.gen(function* () {
        const caller = yield* Effect.forkChild(engine.saved.publish(prepared, personOf("ann"), "several"));
        yield* Deferred.await(reached);
        const leaving = yield* Effect.forkChild(Fiber.interrupt(caller));
        yield* Effect.sleep("20 millis");
        yield* Deferred.succeed(release, undefined);
        yield* Fiber.join(leaving);
      }),
    );
    const { candidates, identities } = await engine.rows();
    expect({ state: (await rowOf(engine, prepared.account))?.held?._tag, status: await engine.statusOf(prepared.account), candidates, identities: identities.length }).toEqual({ state: "Active", status: "ready", candidates: [], identities: 1 });
  });
});

describe("an account whose folder has another name", () => {
  test("has its Chrome start in that folder at its first call, and its storage counts that folder", async () => {
    const root = scratch("saved-folder");
    const engine = await started(root);
    const x = await connect(root, engine, "ann");
    await engine.disconnect(x);
    const { folder } = await prepareFor(root, engine, "ann").then(async (prepared) => (await engine.publish(prepared, "ann"), prepared));
    await engine.close();
    const again = await started(root, { lease: chromeLease(root) });
    const before = existsSync(accountLayout(root, folder).generations);
    const [origin = ""] = fixtureRecipe.origins.keys();
    const call = await failureOf(again, Effect.provideService(Effect.scoped(again.lease.leaseOf(x).acquire(origin, { unpaused: Effect.void })), InstalledChromes, Effect.succeed([installedChrome])));
    const mirror = await again.mirror();
    if (mirror._tag !== "Started") throw new Error(`The mirror is ${mirror._tag}.`);
    const shown = await again.run(mirror.storage.show([x], () => true));
    expect({ call, before, after: existsSync(accountLayout(root, folder).generations), folders: foldersIn(root), other: shown.other.apparent, profile: shown.destinations.some(({ categories }) => categories.some(({ category }) => category === "profile")) }).toEqual({
      call: "SessionUnavailable",
      before: false,
      after: true,
      folders: [folder],
      other: 0,
      profile: true,
    });
  });
});

describe("what is private", () => {
  test("the subject, the folder and the label stand in no log line, no error and nowhere in the registry", async () => {
    const root = scratch("saved-private");
    const { ann, label } = people;
    const engine = await started(root);
    const x = await connect(root, engine, ann);
    await engine.disconnect(x);
    const earlier = await prepareFor(root, engine, ann);
    await engine.publish(earlier, ann);
    await engine.disconnect(x);
    await engine.close();
    labelled(root, x, label);
    let held = true;
    const again = await started(root, { table: Effect.suspend(() => (held ? Effect.fail(new SetupFailed({ setup: "the process table", detail: accountLayout(root, earlier.folder).root })) : Effect.succeed([]))) });
    const prepared = await prepareFor(root, again, ann);
    const answer = await again.publish(prepared, ann);
    const refused = await again.publish(await prepareFor(root, again, "another person"), "another person", "one");
    held = false;
    await again.close();
    const registry = readdirSync(root).filter((name) => name.startsWith("accounts.sqlite")).map((name) => readFileSync(path.join(root, name)).toString("latin1"));
    await Effect.runPromise(writeRecord(accountLayout(root, prepared.folder), { pid: 2_147_483_646, created: "never", profile: accountLayout(root, prepared.folder).profile }));
    const unlisted = Effect.fail(new SetupFailed({ setup: "the process table", detail: accountLayout(root, prepared.folder).root }));
    const later = await started(root, { lease: chromeLease(root, unlisted) });
    await later.swept();
    const texts = [...engine.logs, ...again.logs, ...later.logs, JSON.stringify([answer, refused]), ...registry];
    const secrets = [ann, "another person", label, ...[earlier, prepared].flatMap(({ folder }) => [folder, Buffer.from(folder).toString("hex")])];
    expect({ kept: again.logs.some((line) => line.startsWith("The files of an ended sign-in stay")), named: later.logs.filter((line) => line.includes(`of account ${x} not recovered`)).length, found: secrets.filter((secret) => texts.some((text) => text.includes(secret))), folders: foldersIn(root) }).toEqual({ kept: true, named: process.platform === "linux" ? 2 : 1, found: [], folders: [prepared.folder] });
  });
});
