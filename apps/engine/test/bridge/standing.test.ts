import { describe, expect, test } from "bun:test";
import { existsSync, writeFileSync } from "node:fs";
import path from "node:path";
import { LoginAttemptId } from "@ownmcp.dev/bridge-sdk/attempt";
import { RouteId } from "@ownmcp.dev/bridge-sdk/identity";
import { type Credentials, ready, unavailable } from "@ownmcp.dev/mirror/credential";
import { Duration, Effect, Latch } from "effect";
import type { BridgeAccount } from "../../src/bridge/pool.ts";
import { memoryKeeper } from "../../src/bridge/session.ts";
import { scratch } from "../harness.ts";
import { fileCredentials } from "../mirror-start.ts";
import { callAction } from "../platform-engine.ts";
import { inFenceFile } from "../saved-accounts.ts";
import { withdrawal } from "../stand-in-registry.ts";
import { type BridgedOptions, bridgedEngine, forgettingDeclared, reportingDeclared } from "./bridged-engine.ts";
import { intakeWith } from "./intakes.ts";
import { bridge } from "./library.ts";
import { type PersonEngine, personEngine } from "./person-engine.ts";
import { pooled } from "./pooled.ts";
import { goOnFile } from "./reporting-bridge.ts";
import { inFile } from "./saved.ts";
import { isAlive, settled } from "./worker.ts";

const reporting: BridgedOptions = { entry: { bridge: "reporting" }, declared: { [bridge]: reportingDeclared } };

type Engine = Pick<PersonEngine, "root" | "notes">;

const startsOf = ({ notes }: Engine, account: string) => notes().filter((note) => note === `start ${account}`).length;

const savedIn = ({ root }: Engine, account: string) => inFile(root, account, (sql) => sql`SELECT id FROM entity WHERE removed_at IS NULL AND body LIKE ${"%After start%"}`);

const gapsIn = ({ root }: Engine, account: string) => inFile(root, account, (sql) => sql`SELECT * FROM change_gap`);

const isSaved = async (engine: Engine, account: string, count: number) => {
  for (const deadline = performance.now() + 30_000; performance.now() < deadline; await Bun.sleep(50)) if ((await savedIn(engine, account)).length === count) return true;
  return false;
};

const startsAnew = async (engine: Awaited<ReturnType<typeof bridgedEngine>>, account: string) => {
  const before = startsOf(engine, account);
  await Effect.runPromise(engine.lease.renew([account]));
  if (!(await isSaved(engine, account, before + 1))) throw new Error("The worker of the other account did not start anew.");
};

const isDue = async ({ connections }: Pick<PersonEngine, "connections">, account: string, due = true) => {
  for (const deadline = performance.now() + 30_000; performance.now() < deadline; await Bun.sleep(20)) if (((await Effect.runPromise(connections.health(account)))?.until !== undefined) === due) return true;
  return false;
};

const folderIn = ({ root }: Engine, account: string) => inFenceFile(root, "SELECT account, folder FROM identity").find(([known]) => known === account)?.[1];

describe("an account that nobody calls", () => {
  test("gets its messages after the start of the engine, a pause and a renewal, and a paused one runs no worker", async () => {
    const engine = await bridgedEngine({ ...reporting, integrations: [bridge, bridge, bridge], paused: [1] });
    const [account = "", paused = "", other = ""] = engine.accounts;
    const afterStart = await isSaved(engine, account, 1);
    await isSaved(engine, other, 1);
    await engine.act("account pause", account);
    const restsInPause = await settled(() => engine.running().length === 1, 30_000);
    await startsAnew(engine, other);
    const inPause = { starts: startsOf(engine, account), saved: (await savedIn(engine, account)).length };
    await engine.act("account resume", account);
    const afterResume = await isSaved(engine, account, 2);
    await Effect.runPromise(engine.lease.renew([account, paused]));
    const afterRenewal = await isSaved(engine, account, 3);
    expect({ afterStart, restsInPause, inPause, afterResume, afterRenewal, starts: [startsOf(engine, account), startsOf(engine, paused)] }).toEqual({ afterStart: true, restsInPause: true, inPause: { starts: 1, saved: 1 }, afterResume: true, afterRenewal: true, starts: [3, 0] });
  }, 120_000);

  test("gets them again once the stop of its bridge is lifted", async () => {
    const engine = await bridgedEngine(reporting);
    const [account = ""] = engine.accounts;
    const before = await isSaved(engine, account, 1);
    engine.registry.publish([], [withdrawal("1.0.0", "1.0.0", bridge)]);
    await engine.refresh();
    const stopped = engine.running();
    engine.registry.publish([]);
    await engine.refresh();
    expect({ before, stopped, after: await isSaved(engine, account, 2) }).toEqual({ before: true, stopped: [], after: true });
  }, 120_000);
});

test("a post that waited for more than seven days goes with one gap at the start of the engine, for a paused account too, and a younger one stays", async () => {
  const stateIn = async (engine: Engine, account: string) => ({
    gaps: (await gapsIn(engine, account)).length,
    waiting: (await inFile(engine.root, account, (sql) => sql`SELECT request FROM intake_post`)).length,
  });
  const after = async (days: number) => {
    const engine = await bridgedEngine({ ...reporting, integrations: [bridge, bridge], paused: [1], postedAt: Date.now() - days * 86_400_000 });
    const [account = "", paused = ""] = engine.accounts;
    await isSaved(engine, account, 1);
    for (const deadline = performance.now() + (days > 7 ? 20_000 : 1_000); performance.now() < deadline && (await stateIn(engine, paused)).waiting > 0; await Bun.sleep(50));
    return { running: await stateIn(engine, account), paused: await stateIn(engine, paused), starts: startsOf(engine, paused) };
  };
  const [gone, kept] = [{ gaps: 1, waiting: 0 }, { gaps: 0, waiting: 1 }];
  expect({ old: await after(7.1), young: await after(6.9) }).toEqual({ old: { running: gone, paused: gone, starts: 0 }, young: { running: kept, paused: kept, starts: 0 } });
}, 90_000);

describe("an account that is paused during a read", () => {
  const duringRead = async (options: BridgedOptions = {}) => {
    const engine = await bridgedEngine({ ...reporting, ...options, integrations: [bridge, bridge] });
    const [account = "", other = ""] = engine.accounts;
    await isSaved(engine, account, 1);
    const [worker = 0] = engine.pids();
    await isSaved(engine, other, 1);
    const leaves = Latch.makeUnsafe();
    const read = Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const wait = (yield* engine.connections.connection(account)).operations?.["wait"];
          const answer = wait?.effect === "read" ? yield* Effect.match(wait.run("an answer"), { onSuccess: (given) => given, onFailure: ({ _tag }) => _tag }) : undefined;
          yield* leaves.await;
          return answer;
        }),
      ),
    );
    if (!(await settled(() => engine.notes().includes(`waits ${account}`), 30_000))) throw new Error("The read did not reach the worker.");
    await engine.act("account pause", account);
    const goesOn = () => {
      writeFileSync(path.join(engine.privateFolderOf(account), goOnFile), "");
      leaves.openUnsafe();
      return read;
    };
    return { engine, account, other, worker, goesOn };
  };

  test("answers the read, and then has no worker and no new message", async () => {
    const { engine, account, other, worker, goesOn } = await duringRead();
    await startsAnew(engine, other);
    const during = isAlive(worker);
    const answer = await goesOn();
    const isGone = await settled(() => !isAlive(worker), 30_000);
    await startsAnew(engine, other);
    expect({ during, answer, isGone, starts: startsOf(engine, account), saved: (await savedIn(engine, account)).length }).toEqual({ during: true, answer: "an answer", isGone: true, starts: 1, saved: 1 });
  }, 120_000);

  test("keeps its worker when it is resumed before the read ends", async () => {
    const { engine, account, other, worker, goesOn } = await duringRead();
    await engine.act("account resume", account);
    const answer = await goesOn();
    await startsAnew(engine, other);
    expect({ answer, isRunning: isAlive(worker), starts: startsOf(engine, account) }).toEqual({ answer: "an answer", isRunning: true, starts: 1 });
  }, 120_000);

  test("gets no worker and no new message after a crash, and both once it is resumed", async () => {
    const { engine, account, worker, goesOn } = await duringRead({ restartMillis: 1_000 });
    process.kill(worker, "SIGKILL");
    const waits = await isDue(engine, account);
    const isOver = await isDue(engine, account, false);
    const called = await Effect.runPromise(Effect.scoped(engine.connections.connection(account)).pipe(Effect.match({ onSuccess: () => "answered", onFailure: ({ _tag }) => _tag })));
    const inPause = { starts: startsOf(engine, account), saved: (await savedIn(engine, account)).length };
    const answer = await goesOn();
    await engine.act("account resume", account);
    expect({ waits, isOver, called, answer, inPause, isSaved: await isSaved(engine, account, 2), starts: startsOf(engine, account) }).toEqual({ waits: true, isOver: true, called: "SessionUnavailable", answer: "ChatError", inPause: { starts: 1, saved: 1 }, isSaved: true, starts: 2 });
  }, 120_000);
});

const lockedStore = (isHeldBack: (ref: Parameters<Credentials["Service"]["lookup"]>[0]) => boolean) => {
  let isLocked = true;
  let tries = 0;
  const locked = unavailable("ItemLocked");
  const fixtureAt = (root: string) => {
    const { lookup, ...base } = fileCredentials(root);
    return {
      credentials: {
        ...base,
        lookup: (ref: Parameters<typeof lookup>[0]) =>
          Effect.suspend(() => {
            if (!isLocked || !isHeldBack(ref)) return lookup(ref);
            tries += 1;
            return Effect.succeed(locked);
          }),
        keyring: Effect.sync(() => {
          if (!isLocked) return ready;
          tries += 1;
          return locked;
        }),
      },
    };
  };
  return { fixtureAt, tries: () => tries, unlock: () => void (isLocked = false) };
};

describe("an account whose key store is locked at the start of the engine", () => {
  const forgetting: BridgedOptions = { ...reporting, declared: { [bridge]: forgettingDeclared }, heldRetry: Duration.millis(20) };

  test.each([
    ["all keys", () => true],
    ["the key of the account", ({ purpose }) => purpose === "mirror"],
  ] as const satisfies ReadonlyArray<readonly [string, Parameters<typeof lockedStore>[0]]>)("gets its messages by itself once %s can be read, without a gap", async (_, isHeldBack) => {
    const { fixtureAt, tries, unlock } = lockedStore(isHeldBack);
    const engine = await bridgedEngine({ ...forgetting, integrations: [bridge, bridge], paused: [1], fixtureAt });
    const [account = "", paused = ""] = engine.accounts;
    const hasTried = await settled(() => tries() > 8, 30_000);
    const during = [...engine.pids()];
    unlock();
    expect({ hasTried, during, isSaved: await isSaved(engine, account, 1), starts: [startsOf(engine, account), startsOf(engine, paused)], gaps: await gapsIn(engine, account) }).toEqual({ hasTried: true, during: [], isSaved: true, starts: [1, 0], gaps: [] });
  }, 120_000);

  test("stays without a worker when it is paused or disconnected before the key can be read", async () => {
    const { fixtureAt, tries, unlock } = lockedStore(({ purpose }) => purpose === "mirror");
    const engine = await bridgedEngine({ ...forgetting, integrations: [bridge, bridge, bridge], fixtureAt });
    const [paused = "", disconnected = "", account = ""] = engine.accounts;
    const hasTried = await settled(() => tries() > 8, 30_000);
    await engine.act("account pause", paused);
    await engine.act("account disconnect", disconnected).catch(() => undefined);
    unlock();
    expect({ hasTried, isSaved: await isSaved(engine, account, 1), starts: [paused, disconnected, account].map((each) => startsOf(engine, each)) }).toEqual({ hasTried: true, isSaved: true, starts: [0, 0, 1] });
  }, 120_000);
});

const startAfter = async (engine: PersonEngine, name: string, published: () => Promise<string>, starts = 1) => {
  const account = await published();
  const at = performance.now();
  const hasStarted = await settled(() => startsOf(engine, account) >= starts, 30_000);
  console.log(`${name}: the worker started ${Math.round(performance.now() - at)} ms after the publication`);
  return { account, hasStarted };
};

describe("an account that was just signed in", () => {
  test("runs its worker without a call", async () => {
    const engine = await personEngine(reporting);
    const { account, hasStarted } = await startAfter(engine, "a new account", () => engine.connected("site/alice", "one"));
    expect({ hasStarted, isSaved: await isSaved(engine, account, 1) }).toEqual({ hasStarted: true, isSaved: true });
  }, 120_000);

  test("runs it also while other accounts still wait for their first start", async () => {
    const engine = await personEngine({ ...reporting, integrations: [bridge, bridge], plans: [{ connects: "too late" }, { connects: "too late" }] });
    const [first = "", second = ""] = engine.accounts;
    await settled(() => startsOf(engine, first) + startsOf(engine, second) > 0);
    const { account, hasStarted } = await startAfter(engine, "a new account beside two that wait", () => engine.connected("site/alice", "one"));
    expect({ hasStarted, waits: startsOf(engine, first) + startsOf(engine, second), isSaved: await isSaved(engine, account, 1) }).toEqual({ hasStarted: true, waits: 1, isSaved: true });
  }, 120_000);

  test("runs it from its new folder without the wait that the failures in the old one had left", async () => {
    const engine = await personEngine({ ...reporting, restartMillis: 600_000 });
    const account = await engine.connected("site/alice", "one");
    await isSaved(engine, account, 1);
    const before = folderIn(engine, account);
    for (const pid of engine.running()) process.kill(pid, "SIGKILL");
    const waits = await isDue(engine, account);
    const { hasStarted } = await startAfter(engine, "a second sign-in after a failure", () => engine.connected("site/alice", "two"), 2);
    expect({ waits, hasStarted, isSaved: await isSaved(engine, account, 2), isNewFolder: folderIn(engine, account) !== before }).toEqual({ waits: true, hasStarted: true, isSaved: true, isNewFolder: true });
  }, 120_000);
});

test("an account whose data is deleted after a disconnect has no folder and no worker left", async () => {
  const engine = await bridgedEngine(reporting);
  const [account = ""] = engine.accounts;
  await isSaved(engine, account, 1);
  await engine.act("account disconnect", account);
  await callAction(engine.endpoint, "account delete-data", { account, classes: ["browser", "mirror"] });
  expect({ running: engine.running(), starts: startsOf(engine, account), folder: existsSync(engine.privateFolderOf(account)) }).toEqual({ running: [], starts: 1, folder: false });
}, 60_000);

describe("a start that nobody asks for", () => {
  const standing = () => pooled({}, (account) => ({ ...account, isStanding: true }), { bridge: "signing" });

  test("is refused during a sign-in, and comes by itself once the sign-in has let go", async () => {
    const { pool, starts, directoryOf, keeperOf } = await standing();
    const during = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const { next } = yield* pool.signIn("a", LoginAttemptId.make("shows"), { bridge, route: RouteId.make("r"), folders: { directory: directoryOf("a"), assets: scratch("assets") }, keeper: keeperOf("a") });
          yield* next();
          yield* pool.stand("a");
          return starts("a");
        }),
      ),
    );
    expect({ during, after: await settled(() => starts("a") === 1, 30_000) }).toEqual({ during: 0, after: true });
  }, 60_000);

  test("is refused while the worker is away for a change, and comes by itself after it", async () => {
    const { pool, starts } = await standing();
    await Effect.runPromise(pool.stand("a"));
    const during = await Effect.runPromise(pool.away("a", Effect.andThen(pool.stand("a"), Effect.sync(() => starts("a")))));
    expect({ during, after: await settled(() => starts("a") === 2, 30_000) }).toEqual({ during: 1, after: true });
  }, 60_000);

  test("comes by itself for an account that is resumed while an earlier start still sees the pause", async () => {
    const open = Latch.makeUnsafe();
    let reads = 0;
    const accountOf = () =>
      Effect.suspend(() => {
        reads += 1;
        return reads === 1 ? Effect.as(open.await, { ...account, isPaused: true }) : Effect.succeed(account);
      });
    const { pool, starts } = await pooled({ accountOf }, undefined, { bridge: "signing" });
    const account: BridgeAccount = { bridge, route: RouteId.make("linked"), folders: { directory: scratch("private"), assets: scratch("assets") }, keeper: memoryKeeper().keeper, intake: intakeWith(), isStanding: true };
    const earlier = Effect.runPromise(Effect.scoped(Effect.exit(pool.connection("a"))));
    await settled(() => reads === 1);
    await Effect.runPromise(pool.stand("a"));
    const during = starts("a");
    open.openUnsafe();
    await earlier;
    expect({ during, after: await settled(() => starts("a") === 1, 30_000) }).toEqual({ during: 0, after: true });
  }, 60_000);
});
