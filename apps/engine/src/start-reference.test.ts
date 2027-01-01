import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { cpSync, existsSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { DateTime, Duration, Effect, Fiber, Latch } from "effect";
import { TestClock } from "effect/testing";
import { connectedAs, connectEngineAt, scriptedBrowser } from "../test/connect-engine.ts";
import { scratch } from "../test/harness.ts";
import { fixtureRecipe, integration } from "../test/platform-engine.ts";
import { probedBrowser } from "../test/probed-browser.ts";
import { assistantAt, closeAll } from "../test/registered-accounts.ts";
import { type Cut, cutting, engineAt, fenceHeld, inFenceFile, personOf, sessionOf, signIn } from "../test/saved-accounts.ts";
import { began, codeStep, guestWith, pageStep, pinStep, type ScriptedBridge, scriptedBridge, type Seen, settled, type StepsWorld, until, withBridges, wordOf } from "../test/scripted-steps.ts";
import { mirrorLayout, registryFile } from "./mirror-layout.ts";
import type { SignedIn } from "./saved-accounts.ts";

const referenceAt = (time: number, number = 1) => {
  const hex = time.toString(16).padStart(12, "0");
  return `${hex.slice(0, 8)}-${hex.slice(8)}-7000-8000-${number.toString(16).padStart(12, "0")}`;
};

const mine = referenceAt(began);

const other = referenceAt(began, 2);

const relay = { integration: "relay" };

const ann = { _tag: "Proven" as const, identity: { authority: "relay.example", subject: "ann" } };

const gone = { _tag: "ReceiptUnavailable" } as const;

const byEngine = { state: "cancelled", attempt: mine, by: "engine" } as const;

const cutOff = (root: string) => {
  const copy = path.join(scratch("start-cut"), "root");
  cpSync(root, copy, { recursive: true, filter: (file) => !file.endsWith("-shm") });
  return copy;
};

const refuses = (bridge: ScriptedBridge) => bridge.last().ends({ _tag: "Unproven", reason: "Unauthenticated" });

const refusedEnd = { state: "refused", attempt: mine } as const;

const writesFail = (isFailing: (statement: string) => boolean) => ({
  executed: (file: string, statement: string) => {
    if (path.basename(file) === path.basename(mirrorLayout("").fence) && /^\s*(?:INSERT|UPDATE|DELETE)\b/iu.test(statement) && isFailing(statement)) throw new Error("The write of the fence failed.");
  },
});

const publishes = (statement: string) => /^UPDATE candidate SET .*former/u.test(statement);

const repairing = (world: StepsWorld, bridge: ScriptedBridge) =>
  Effect.gen(function* () {
    const account = yield* world.connected(bridge, relay, "ann");
    yield* world.begins(bridge, { account }, mine);
    return account;
  });

const repaired = (world: StepsWorld, bridge: ScriptedBridge, account: string) =>
  Effect.gen(function* () {
    const { attempt } = yield* world.begins(bridge, { account });
    return yield* connects(world, bridge, attempt);
  });

const startsIn = (root: string) => inFenceFile(root, "SELECT attempt, result FROM sign_in_start ORDER BY attempt");

const refusedPath = (seen: Seen) => ("_tag" in seen && seen._tag === "InputInvalid" ? seen.paths : seen);

const connects = ({ word }: StepsWorld, bridge: ScriptedBridge, attempt: string) =>
  Effect.gen(function* () {
    bridge.last().ends(ann);
    return yield* word(attempt, "connected");
  });

describe("the same start again", () => {
  test("is one sign-in, also when both arrive at once, and answers with its step and then with its end", () => {
    const bridge = scriptedBridge();
    return withBridges("start-again", { relay: bridge }, (world) =>
      Effect.gen(function* () {
        const both = yield* Effect.all([world.asks(relay, mine), world.asks(relay, mine)], { concurrency: "unbounded" });
        yield* until(Effect.sync(() => bridge.runs.length > 0));
        bridge.last().offers(pinStep());
        const step = yield* world.step(mine);
        const during = yield* world.asks(relay, mine);
        bridge.last().ends({ _tag: "Unproven", reason: "Unauthenticated" });
        yield* world.word(mine, "refused");
        const after = yield* world.asks(relay, mine);
        expect({ both, during, after, runs: bridge.runs.length }).toMatchObject({ both: [mine, mine].map((attempt) => ({ state: "opening", attempt })), during: { state: "step", attempt: mine, step: { id: step } }, after: { state: "refused", attempt: mine }, runs: 1 });
      }),
    );
  });

  test("is one sign-in when both wait until a change of the integration is over", () => {
    const bridge = scriptedBridge();
    return withBridges("start-waits", { relay: bridge }, (world) =>
      Effect.gen(function* () {
        const change = Latch.makeUnsafe();
        yield* Effect.forkChild(world.connects.between("relay", change.await));
        yield* Effect.repeat(Effect.yieldNow, { times: 20 });
        const both = yield* Effect.forkChild(Effect.all([world.asks(relay, mine), world.asks(relay, mine)], { concurrency: "unbounded" }));
        yield* Effect.repeat(Effect.yieldNow, { times: 20 });
        const before = (yield* world.connects.running).length;
        yield* change.open;
        const seen = yield* Fiber.join(both);
        yield* until(Effect.sync(() => bridge.runs.length > 0));
        expect({ before, seen, runs: bridge.runs.length }).toEqual({ before: 0, seen: [{ state: "opening", attempt: mine }, { state: "opening", attempt: mine }], runs: 1 });
      }),
    );
  });

  test("lets the caller of a value leave while the start still waits", () => {
    const bridge = scriptedBridge();
    return withBridges("start-leave", { relay: bridge }, (world) =>
      Effect.gen(function* () {
        const change = Latch.makeUnsafe();
        yield* Effect.forkChild(world.connects.between("relay", change.await));
        yield* settled;
        const starting = yield* Effect.forkChild(world.asks(relay, mine));
        yield* settled;
        const answering = yield* Effect.forkChild(world.answer(mine, "step", { pin: "1" }));
        yield* settled;
        const leaving = yield* Effect.forkChild(Fiber.interrupt(answering));
        yield* until(Effect.sync(() => leaving.pollUnsafe() !== undefined));
        const waits = starting.pollUnsafe() === undefined;
        yield* change.open;
        expect({ waits, start: wordOf(yield* Fiber.join(starting)) }).toEqual({ waits: true, start: "opening" });
      }),
    );
  });

  test("answers after a cut of the engine that the engine ended the sign-in, as a follow and a cancel do, and opens nothing", async () => {
    const [before, after] = [scriptedBridge(), scriptedBridge()];
    const root = await withBridges("start-cut", { relay: before }, (world) => Effect.map(world.begins(before, relay, mine), () => cutOff(world.root)));
    const seen = await withBridges("start-cut", { relay: after }, (world) => Effect.all([world.asks(relay, mine), world.follow(mine), world.cancels(mine), world.asks(relay, mine)]), { root, at: began + 5_000 });
    expect({ seen, runs: [before.runs.length, after.runs.length] }).toEqual({ seen: [byEngine, byEngine, byEngine, byEngine], runs: [1, 0] });
  });

  test("can be read for 600 seconds after the restart that ended it", async () => {
    const [before, after] = [scriptedBridge(), scriptedBridge()];
    const root = await withBridges("start-cut-late", { relay: before }, (world) => Effect.map(world.begins(before, relay, mine), () => cutOff(world.root)));
    const seen = await withBridges("start-cut-late", { relay: after }, (world) => Effect.andThen(TestClock.adjust(600_001), world.asks(relay, mine)), { root, at: began + 5_000 });
    expect({ seen, runs: after.runs.length }).toEqual({ seen: gone, runs: 0 });
  });

  test.each([
    ["refused", (bridge: ScriptedBridge) => bridge.last().ends({ _tag: "Unproven", reason: "Unauthenticated" }), { state: "refused", attempt: mine }],
    ["expired", (bridge: ScriptedBridge) => bridge.last().ends({ _tag: "WaitEnded", cause: "expired" }), { state: "expired", attempt: mine, source: "provider" }],
    ["Cooldown", (bridge: ScriptedBridge) => bridge.last().ends({ _tag: "Unproven", reason: "RateLimited", retryAfter: Duration.seconds(90) }), { _tag: "Cooldown", until: DateTime.makeUnsafe(began + 90_000), untilOrigin: "provider" }],
    ["connected", (bridge: ScriptedBridge) => bridge.last().ends(ann), { state: "connected", attempt: mine }],
  ] as const)("answers after a restart with the end that was reached: %s", async (word, ends, expected) => {
    const [before, after] = [scriptedBridge(), scriptedBridge()];
    const first = await withBridges("start-ends", { relay: before }, (world) =>
      Effect.gen(function* () {
        yield* world.begins(before, relay, mine);
        ends(before);
        const end = yield* world.word(mine, word);
        yield* world.close;
        return { root: world.root, end };
      }),
    );
    const again = await withBridges("start-ends", { relay: after }, (world) => world.asks(relay, mine), { root: first.root, at: began + 5_000 });
    expect(first.end).toMatchObject(expected);
    expect({ again, runs: after.runs.length }).toEqual({ again: first.end, runs: 0 });
  });

  test("answers after a restart that the caller cancelled it", async () => {
    const [before, after] = [scriptedBridge(), scriptedBridge()];
    const root = await withBridges("start-cancel", { relay: before }, (world) => Effect.as(Effect.andThen(world.begins(before, relay, mine), Effect.andThen(world.cancels(mine), world.close)), world.root));
    expect(await withBridges("start-cancel", { relay: after }, (world) => world.asks(relay, mine), { root, at: began + 5_000 })).toEqual({ ...byEngine, by: "caller" });
  });

  test("with other arguments is refused, and the sign-in runs on", () => {
    const bridge = scriptedBridge();
    return withBridges("start-arguments", { relay: bridge, second: bridge }, (world) =>
      Effect.gen(function* () {
        yield* world.begins(bridge, { ...relay, label: "Work" }, mine);
        const changed = yield* Effect.forEach([relay, { ...relay, label: "Home" }, { ...relay, label: "Work", site: "https://school.example" } as const, { integration: "second", label: "Work" }, { account: "a1" }], (target) => world.asks(target, mine));
        const same = yield* world.asks({ ...relay, label: "Work" }, mine);
        expect({ changed: changed.map(refusedPath), same: wordOf(same), runs: bridge.runs.length }).toEqual({ changed: changed.map(() => ["/attempt"]), same: "opening", runs: 1 });
      }),
    );
  });

  test("by another caller reads nothing and ends nothing, before and after a cut", async () => {
    const [before, after] = [scriptedBridge(), scriptedBridge()];
    const [first, second] = [guestWith("first", []), guestWith("second", [])];
    const root = await withBridges("start-callers", { relay: before }, (world) =>
      Effect.gen(function* () {
        yield* world.beginsFor(before, first, relay, mine);
        const seen = [yield* world.asksFor(second, relay, mine), yield* world.followsFor(second, mine), yield* world.asks(relay, mine)];
        expect({ seen, own: [wordOf(yield* world.asksFor(first, relay, mine)), wordOf(yield* world.followsFor(first, mine))] }).toEqual({ seen: [gone, gone, gone], own: ["opening", "opening"] });
        return cutOff(world.root);
      }),
    );
    const seen = await withBridges("start-callers", { relay: after }, (world) => Effect.all([world.asksFor(second, relay, mine), world.followsFor(second, mine), world.asks(relay, mine), world.follow(mine), world.asksFor(first, relay, mine), world.followsFor(first, mine)]), { root, at: began + 5_000 });
    expect({ seen, runs: [before.runs.length, after.runs.length] }).toEqual({ seen: [gone, gone, gone, gone, byEngine, byEngine], runs: [1, 0] });
  });

  test("by an assistant hides an account that it cannot see, and is refused once it no longer manages the account", () => {
    const bridge = scriptedBridge({ accounts: "several" });
    return withBridges("start-rights", { relay: bridge }, (world) =>
      Effect.gen(function* () {
        const blind = guestWith("first", []);
        yield* world.beginsFor(bridge, blind, relay, mine);
        bridge.last().ends(ann);
        yield* world.word(mine, "connected");
        const hidden = yield* world.asksFor(blind, relay, mine);
        const [account = ""] = yield* world.accounts;
        yield* world.signsOut(account);
        yield* world.beginsFor(bridge, guestWith("first", [account]), { account }, other);
        expect({ hidden, withdrawn: yield* world.asksFor(blind, { account }, other) }).toEqual({ hidden: { state: "connected", attempt: mine }, withdrawn: { _tag: "GrantDenied" } });
      }),
    );
  });

  test("keeps its own end when a follow and the first start wait for the same unlock", async () => {
    let isLocked = true;
    const [before, after] = [scriptedBridge(), scriptedBridge()];
    const root = await withBridges("start-follow", { relay: before }, (world) => Effect.as(Effect.andThen(world.begins(before, relay, other), Effect.andThen(world.cancels(other), world.close)), world.root));
    const seen = await withBridges(
      "start-follow",
      { relay: after },
      (world) =>
        Effect.gen(function* () {
          yield* world.follow(mine);
          isLocked = false;
          yield* Effect.all([world.asks(relay, mine), world.follow(mine), world.cancels(other)], { concurrency: "unbounded" });
          yield* until(Effect.sync(() => after.runs.length > 0));
          refuses(after);
          yield* until(Effect.map(world.connects.running, (running) => running.length === 0));
          return yield* world.follow(mine);
        }),
      { root, at: began + 5_000, fixture: { unavailable: () => isLocked, cause: "ItemLocked" } },
    );
    expect(seen).toEqual(refusedEnd);
  });

  test("with the id of a start that chose none is refused, and the sign-in runs on", () => {
    const bridge = scriptedBridge();
    return withBridges("start-returned", { relay: bridge }, (world) =>
      Effect.gen(function* () {
        const { attempt } = yield* world.begins(bridge, relay);
        const [own, foreign] = [yield* world.asks(relay, attempt), yield* world.asksFor(guestWith("first", []), relay, attempt)];
        expect({ own: refusedPath(own), foreign, runs: bridge.runs.length, still: wordOf(yield* world.follow(attempt)) }).toEqual({ own: ["/attempt"], foreign: gone, runs: 1, still: "opening" });
      }),
    );
  });
});

describe("an end that cannot be stored", () => {
  test("is not told, and is told and kept once the store can be written", async () => {
    const [before, after] = [scriptedBridge(), scriptedBridge()];
    const root = await withBridges("start-held", { relay: before }, (world) =>
      Effect.gen(function* () {
        const account = yield* repairing(world, before);
        const release = fenceHeld(world.root);
        refuses(before);
        yield* until(Effect.map(world.follow(mine), (seen) => wordOf(seen) !== "opening"));
        const held = yield* Effect.all([world.asks({ account }, mine), world.follow(mine), world.cancels(mine)]);
        release();
        const first = yield* world.asks({ account }, mine);
        yield* repaired(world, before, account);
        expect({ held: held.map(wordOf), first }).toEqual({ held: ["StoreLocked", "StoreLocked", "StoreLocked"], first: refusedEnd });
        yield* world.close;
        return { root: world.root, account };
      }),
    );
    const again = await withBridges("start-held", { relay: after }, (world) => world.asks({ account: root.account }, mine), { root: root.root, at: began + 5_000 });
    expect({ again, runs: after.runs.length }).toEqual({ again: refusedEnd, runs: 0 });
  });

  test("is stored when the engine closes, or else the restarted engine has ended the sign-in, also after a later repair", async () => {
    const seen = async (isHeldAtClose: boolean) => {
      const bridges = [scriptedBridge(), scriptedBridge(), scriptedBridge()] as const;
      const first = await withBridges("start-held-close", { relay: bridges[0] }, (world) =>
        Effect.gen(function* () {
          const account = yield* repairing(world, bridges[0]);
          const release = fenceHeld(world.root);
          refuses(bridges[0]);
          yield* until(Effect.map(world.follow(mine), (word) => wordOf(word) === "StoreLocked"));
          if (!isHeldAtClose) release();
          yield* world.close;
          if (isHeldAtClose) release();
          return { account, root: world.root };
        }),
      );
      const place = { root: first.root, at: began + 5_000 };
      const second = await withBridges("start-held-close", { relay: bridges[1] }, (world) => Effect.andThen(repaired(world, bridges[1], first.account), Effect.ensuring(world.asks({ account: first.account }, mine), world.close)), place);
      const third = await withBridges("start-held-close", { relay: bridges[2] }, (world) => world.asks({ account: first.account }, mine), place);
      return { second, third, runs: bridges.map(({ runs }) => runs.length) };
    };
    expect({ released: await seen(false), held: await seen(true) }).toEqual({ released: { second: refusedEnd, third: refusedEnd, runs: [2, 1, 0] }, held: { second: byEngine, third: byEngine, runs: [2, 1, 0] } });
  });

  test("is no longer kept 600 seconds after it, also when it is stored later", async () => {
    let isFull = false;
    const [before, after] = [scriptedBridge(), scriptedBridge()];
    const fixture = writesFail(() => isFull);
    const root = await withBridges(
      "start-held-late",
      { relay: before },
      (world) =>
        Effect.gen(function* () {
          yield* world.begins(before, relay, mine);
          isFull = true;
          before.last().ends({ _tag: "WaitEnded", cause: "expired" });
          yield* until(Effect.map(world.follow(mine), (seen) => wordOf(seen) !== "opening"));
          yield* TestClock.adjust(600_001);
          const held = yield* world.follow(mine);
          isFull = false;
          expect({ held: wordOf(held), later: yield* world.follow(mine), again: yield* world.asks(relay, mine) }).toEqual({ held: "StoreLocked", later: gone, again: gone });
          yield* world.close;
          return world.root;
        }),
      { fixture },
    );
    expect(await withBridges("start-held-late", { relay: after }, (world) => world.asks(relay, mine), { root, at: began + 600_002 })).toEqual(gone);
  });

  test.each([
    ["connected, while the account stays connected", false, "connected"],
    ["unknown, once the account was disconnected", true, "OutcomeUnknown"],
  ] as const)("of a repair that connected is %s", async (_, disconnects, word) => {
    let isPublishing = false;
    const [before, after] = [scriptedBridge(), scriptedBridge()];
    const fixture = writesFail((statement) => {
      isPublishing ||= publishes(statement);
      return isPublishing && /^INSERT INTO sign_in_start /u.test(statement);
    });
    const first = await withBridges(
      "start-held-repair",
      { relay: before },
      (world) =>
        Effect.gen(function* () {
          const account = yield* repairing(world, before);
          before.last().ends(ann);
          yield* until(Effect.map(world.follow(mine), (seen) => !["opening", "checking"].includes(wordOf(seen))));
          const told = wordOf(yield* world.follow(mine));
          if (disconnects) yield* world.disconnect(account);
          yield* world.close;
          return { account, told, root: world.root };
        }),
      { fixture },
    );
    const again = await withBridges("start-held-repair", { relay: after }, (world) => Effect.all([world.asks({ account: first.account }, mine), world.follow(mine)]), { root: first.root, at: began + 5_000 });
    expect({ told: first.told, again: again.map(wordOf), runs: after.runs.length }).toEqual({ told: "StoreLocked", again: [word, word], runs: 0 });
  });

  const unreadable = (list: string) => {
    const aside = `${list}.aside`;
    renameSync(list, aside);
    writeFileSync(list, "no list of accounts".repeat(100));
    return () => renameSync(aside, list);
  };

  const placedElsewhere = (list: string) => {
    const places = (placement: string) => {
      using accounts = new Database(list);
      accounts.run("UPDATE account SET placement = ?", [placement]);
    };
    places("elsewhere");
    return () => places("device");
  };

  test.each([
    ["the list of accounts can be read", unreadable, true],
    ["this version knows the place of the account", placedElsewhere, false],
  ] as const)("of a new account is read from the account, and not before %s", async (_, spoils, isReadAgain) => {
    let isFull = false;
    const [before, after] = [scriptedBridge(), scriptedBridge()];
    const root = await withBridges(
      "start-list",
      { relay: before },
      (world) =>
        Effect.gen(function* () {
          yield* world.begins(before, relay, mine);
          isFull = true;
          before.last().ends(ann);
          yield* until(Effect.map(world.accounts, (accounts) => accounts.length === 1));
          yield* until(Effect.map(world.follow(mine), (seen) => wordOf(seen) === "StoreLocked"));
          yield* world.close;
          return world.root;
        }),
      { fixture: writesFail((statement) => isFull && /^INSERT INTO sign_in_start /u.test(statement)) },
    );
    const mends = spoils(registryFile(root));
    const reads = (world: StepsWorld) => Effect.map(Effect.all([world.asks(relay, mine), world.follow(mine)]), (seen) => seen.map(wordOf));
    const place = { root, at: began + 5_000 };
    const { unread, same } = await withBridges("start-list", { relay: after }, (world) => Effect.gen(function* () {
      const held = yield* reads(world);
      if (isReadAgain) mends();
      return { unread: held, same: isReadAgain ? yield* reads(world) : undefined };
    }), place);
    if (!isReadAgain) mends();
    const read = same ?? (await withBridges("start-list", { relay: after }, reads, place));
    expect({ unread, read, runs: after.runs.length }).toEqual({ unread: ["StoreRefused", "StoreRefused"], read: ["connected", "connected"], runs: 0 });
  });

  test("is kept by itself when nobody asks for it", () => {
    const bridge = scriptedBridge();
    return withBridges("start-unasked", { relay: bridge }, (world) =>
      Effect.gen(function* () {
        yield* world.begins(bridge, relay, mine);
        refuses(bridge);
        yield* until(Effect.sync(() => startsIn(world.root)[0]?.[1] !== null));
        expect(startsIn(world.root).map(([attempt, result]) => [attempt, JSON.parse(String(result))._tag])).toEqual([[mine, "Refused"]]);
      }),
    );
  });

  test("is stored before the next sign-in begins", async () => {
    const [before, after] = [scriptedBridge(), scriptedBridge()];
    const { root, account } = await withBridges("start-held-next", { relay: before }, (world) =>
      Effect.gen(function* () {
        const held = yield* repairing(world, before);
        const release = fenceHeld(world.root);
        refuses(before);
        yield* until(Effect.map(world.follow(mine), (seen) => wordOf(seen) === "StoreLocked"));
        release();
        yield* world.begins(before, { account: held });
        return { root: cutOff(world.root), account: held };
      }),
    );
    expect(await withBridges("start-held-next", { relay: after }, (world) => world.asks({ account }, mine), { root, at: began + 5_000 })).toEqual(refusedEnd);
  });

  test("is the same in this engine and after a restart when the store already knows another one", async () => {
    let isFull = true;
    let isPublishing = false;
    const [before, after] = [scriptedBridge(), scriptedBridge()];
    const fixture = writesFail((statement) => {
      isPublishing ||= publishes(statement);
      return isFull && isPublishing && /^INSERT INTO sign_in_start /u.test(statement);
    });
    const first = await withBridges(
      "start-known",
      { relay: before },
      (world) =>
        Effect.gen(function* () {
          const account = yield* repairing(world, before);
          before.last().ends(ann);
          yield* until(Effect.map(world.follow(mine), (seen) => wordOf(seen) === "StoreLocked"));
          yield* world.disconnect(account);
          isFull = false;
          yield* world.settles(account);
          const seen = yield* world.follow(mine);
          yield* world.close;
          return { account, seen: wordOf(seen), root: world.root };
        }),
      { fixture },
    );
    const again = await withBridges("start-known", { relay: after }, (world) => world.asks({ account: first.account }, mine), { root: first.root, at: began + 5_000 });
    expect([first.seen, wordOf(again)]).toEqual(["OutcomeUnknown", "OutcomeUnknown"]);
  });

  test("does not open a second sign-in when the first one of a new installation is cancelled at once", async () => {
    const [before, after] = [scriptedBridge(), scriptedBridge()];
    const root = await withBridges("start-early", { relay: before }, (world) =>
      Effect.gen(function* () {
        const starting = yield* Effect.forkChild(world.asks(relay, mine));
        yield* until(Effect.map(world.cancels(mine), (seen) => wordOf(seen) === "cancelled"));
        const copy = cutOff(world.root);
        yield* Fiber.join(starting);
        return copy;
      }),
    );
    const again = await withBridges("start-early", { relay: after }, (world) => world.asks(relay, mine), { root, at: began + 5_000 });
    expect({ again, runs: after.runs.length }).toEqual({ again: { ...byEngine, by: "caller" }, runs: 0 });
  });
});

describe("a start whose record cannot be written", () => {
  test("answers with the error, opens nothing, and opens one sign-in once the store can be written", () => {
    let isFull = false;
    const bridge = scriptedBridge();
    return withBridges(
      "start-unwritten",
      { relay: bridge },
      (world) =>
        Effect.gen(function* () {
          yield* world.begins(bridge, relay);
          refuses(bridge);
          yield* until(Effect.map(world.connects.running, (running) => running.length === 0));
          isFull = true;
          const seen = [yield* world.asks(relay, mine), yield* world.asks(relay, mine)];
          const [runs, rows] = [bridge.runs.length, startsIn(world.root)];
          isFull = false;
          const later = yield* world.begins(bridge, relay, mine);
          expect({ seen: seen.map(wordOf), runs, rows, later: later.attempt, all: bridge.runs.length }).toEqual({ seen: ["StoreLocked", "StoreLocked"], runs: 1, rows: [], later: mine, all: 2 });
        }),
      { fixture: writesFail(() => isFull) },
    );
  });

  test("waits for a change of the integration that begins meanwhile, and then opens one sign-in", () => {
    const change = Latch.makeUnsafe();
    const bridge = scriptedBridge();
    let world: StepsWorld | undefined;
    let isChanging = false;
    const fixture = {
      executed: (_: string, statement: string) => {
        if (isChanging || world === undefined || !/^INSERT INTO sign_in_start /u.test(statement)) return;
        isChanging = true;
        Effect.runFork(world.connects.between("relay", change.await));
      },
    };
    return withBridges(
      "start-changes",
      { relay: bridge },
      (given) =>
        Effect.gen(function* () {
          world = given;
          const starting = yield* Effect.forkChild(given.asks(relay, mine));
          yield* until(Effect.sync(() => isChanging && existsSync(mirrorLayout(given.root).fence) && startsIn(given.root).length === 0));
          const during = bridge.runs.length;
          yield* change.open;
          const seen = yield* Fiber.join(starting);
          yield* until(Effect.sync(() => bridge.runs.length > 0));
          expect({ during, seen: wordOf(seen), runs: bridge.runs.length, rows: startsIn(given.root) }).toEqual({ during: 0, seen: "opening", runs: 1, rows: [[mine, null]] });
        }),
      { fixture },
    );
  });
});

describe("a locked store", () => {
  test.each(["asks", "follow", "cancels"] as const)("answers that it is locked, and after the unlock with the kept end: %s", async (call) => {
    let isLocked = true;
    const [before, after] = [scriptedBridge(), scriptedBridge()];
    const root = await withBridges("start-locked", { relay: before }, (world) =>
      Effect.gen(function* () {
        yield* world.begins(before, relay, mine);
        refuses(before);
        yield* world.word(mine, "refused");
        yield* world.close;
        return world.root;
      }),
    );
    const seen = await withBridges(
      "start-locked",
      { relay: after },
      (world) =>
        Effect.gen(function* () {
          const reads = { asks: world.asks(relay, mine), follow: world.follow(mine), cancels: world.cancels(mine) }[call];
          const locked = yield* reads;
          isLocked = false;
          return { locked: wordOf(locked), open: yield* reads };
        }),
      { root, at: began + 5_000, fixture: { unavailable: () => isLocked, cause: "ItemLocked" } },
    );
    expect({ seen, runs: after.runs.length }).toEqual({ seen: { locked: "StoreLocked", open: refusedEnd }, runs: 0 });
  });

  test("that another program held when the engine began is opened by the same start again", async () => {
    const [before, after] = [scriptedBridge(), scriptedBridge()];
    const first = await withBridges("start-busy", { relay: before }, (world) =>
      Effect.gen(function* () {
        const account = yield* world.connected(before, relay, "ann");
        yield* world.close;
        return { root: world.root, account };
      }),
    );
    const release = fenceHeld(first.root);
    const seen = await withBridges(
      "start-busy",
      { relay: after },
      (world) =>
        Effect.gen(function* () {
          const held = yield* world.asks({ account: first.account }, mine);
          release();
          const again = yield* world.asks({ account: first.account }, mine);
          yield* until(Effect.sync(() => after.runs.length > 0));
          return [held, again].map(wordOf);
        }),
      { root: first.root, at: began + 5_000 },
    );
    expect({ seen, runs: after.runs.length }).toEqual({ seen: ["StoreLocked", "opening"], runs: 1 });
  });

  test("tells another assistant no more about an ended sign-in than about an id that nobody used", () => {
    const bridge = scriptedBridge();
    const [owner, stranger] = [guestWith("default", []), guestWith("work", [])];
    return withBridges("start-stranger", { relay: bridge }, (world) =>
      Effect.gen(function* () {
        yield* world.beginsFor(bridge, owner, relay, mine);
        const release = fenceHeld(world.root);
        refuses(bridge);
        yield* until(Effect.map(world.followsFor(owner, mine), (seen) => wordOf(seen) === "StoreLocked"));
        const seen = yield* Effect.forEach([mine, other], (attempt) => Effect.all([world.followsFor(stranger, attempt), world.followsFor(stranger, attempt, "opening"), world.followsFor(stranger, attempt, undefined, "step")]));
        release();
        expect(seen).toEqual([
          [gone, gone, gone],
          [gone, gone, gone],
        ]);
      }),
    );
  });
});

describe("a clock that was 20 minutes ahead", () => {
  const ahead = began + 1_200_000;

  test.each([
    ["a refused new account", false, refuses, "refused"],
    ["a connected new account", false, (bridge: ScriptedBridge) => bridge.last().ends(ann), "connected"],
    ["a refused repair", true, refuses, "refused"],
  ] as const)("opens no second sign-in after a restart: %s", async (_, repairs, ends, word) => {
    const [before, between, after] = [scriptedBridge({ accounts: "several" }), scriptedBridge({ accounts: "several" }), scriptedBridge({ accounts: "several" })];
    const { root, target } = await withBridges("start-ahead", { relay: before }, (world) =>
      Effect.gen(function* () {
        const given = repairs ? { account: yield* repairing(world, before) } : relay;
        if (!repairs) yield* world.begins(before, relay, mine);
        ends(before);
        yield* world.word(mine, word);
        yield* world.close;
        return { root: world.root, target: given };
      }),
    );
    await withBridges("start-ahead", { relay: between }, (world) => world.close, { root, at: ahead });
    const cleared = startsIn(root);
    const seen = await withBridges("start-ahead", { relay: after }, (world) => Effect.all([world.asks(target, mine), Effect.map(world.asks(target, referenceAt(began + 60_000, 2)), wordOf)]), { root, at: began + 60_000 });
    expect({ cleared, seen }).toEqual({ cleared: [], seen: [gone, "opening"] });
  });

  test("opens no second sign-in in the same engine", () => {
    const bridge = scriptedBridge();
    return withBridges("start-jump", { relay: bridge }, (world) =>
      Effect.gen(function* () {
        const account = yield* repairing(world, bridge);
        refuses(bridge);
        yield* world.word(mine, "refused");
        yield* TestClock.setTime(ahead);
        yield* world.begins(bridge, { account }, referenceAt(ahead, 2));
        refuses(bridge);
        yield* world.word(referenceAt(ahead, 2), "refused");
        yield* TestClock.setTime(began + 60_000);
        expect({ seen: yield* world.asks({ account }, mine), runs: bridge.runs.length }).toEqual({ seen: gone, runs: 3 });
      }),
    );
  });
});

describe("the same attempt in capitals", () => {
  test("is the same sign-in for a start, a follow, a code, a value and a cancel", () => {
    const bridge = scriptedBridge();
    const [small, large] = [referenceAt(began, 0xabcdef), referenceAt(began, 0xabcdef).toUpperCase()];
    return withBridges("start-capitals", { relay: bridge }, (world) =>
      Effect.gen(function* () {
        const { run } = yield* world.begins(bridge, relay, small);
        run.offers(codeStep("1234"));
        const code = yield* world.step(small);
        const shown = yield* world.code(large, code);
        run.offers(pinStep());
        const pin = yield* world.step(small, code);
        const answered = yield* Effect.forkChild(world.answer(large, pin, { pin: "1" }));
        yield* until(Effect.sync(() => run.answers.length > 0));
        const seen = [yield* world.asks(relay, large), yield* world.follow(large), yield* world.cancels(large), yield* world.asks(relay, large)];
        yield* Fiber.join(answered);
        expect({ shown, seen: seen.map((one) => [wordOf(one), "attempt" in one ? one.attempt : undefined]), runs: bridge.runs.length }).toEqual({ shown: { code: { qr: "1234" } }, seen: [["checking", small], ["checking", small], ["cancelled", small], ["cancelled", small]], runs: 1 });
      }),
    );
  });
});

describe("another attempt of an assistant after an ended one", () => {
  test("opens its own sign-in after a connected one", () => {
    const bridge = scriptedBridge({ accounts: "several" });
    return withBridges("start-after-connected", { relay: bridge }, (world) =>
      Effect.gen(function* () {
        const guest = guestWith("first", []);
        yield* world.beginsFor(bridge, guest, relay, mine);
        yield* connects(world, bridge, mine);
        const { attempt } = yield* world.beginsFor(bridge, guest, relay, other);
        expect({ attempt, runs: bridge.runs.length }).toEqual({ attempt: other, runs: 2 });
      }),
    );
  });

  test("gets the refusal of a refused one, and opens nothing", () => {
    const bridge = scriptedBridge({ accounts: "several" });
    return withBridges("start-after-refused", { relay: bridge }, (world) =>
      Effect.gen(function* () {
        const guest = guestWith("first", []);
        yield* world.beginsFor(bridge, guest, relay, mine);
        refuses(bridge);
        yield* world.word(mine, "refused");
        expect({ seen: yield* world.asksFor(guest, relay, other), runs: bridge.runs.length }).toEqual({ seen: refusedEnd, runs: 1 });
      }),
    );
  });
});

describe("a second attempt for a site or account with a running sign-in", () => {
  test("is refused, and stays refused after the first one has finished and after a restart", async () => {
    const [before, after] = [scriptedBridge({ accounts: "several" }), scriptedBridge({ accounts: "several" })];
    const active = { _tag: "AttemptActive", attempt: mine } as const;
    const root = await withBridges("start-rival", { relay: before }, (world) =>
      Effect.gen(function* () {
        yield* world.begins(before, relay, mine);
        const during = yield* world.asks(relay, other);
        yield* connects(world, before, mine);
        expect({ during, later: yield* world.asks(relay, other), follow: yield* world.follow(other) }).toEqual({ during: active, later: active, follow: active });
        yield* world.close;
        return world.root;
      }),
    );
    const again = await withBridges("start-rival", { relay: after }, (world) => world.asks(relay, other), { root, at: began + 5_000 });
    expect({ again, runs: [before.runs.length, after.runs.length] }).toEqual({ again: active, runs: [1, 0] });
  });

  test("opens one sign-in when both arrive at once, for a new account and for a repair", () => {
    const bridge = scriptedBridge();
    return withBridges("start-rivals", { relay: bridge }, (world) =>
      Effect.gen(function* () {
        const race = (target: Parameters<StepsWorld["asks"]>[0], attempts: ReadonlyArray<string>) => Effect.map(Effect.all(attempts.map((attempt) => world.asks(target, attempt)), { concurrency: "unbounded" }), (seen) => seen.map(wordOf).toSorted());
        const added = yield* race(relay, [mine, other]);
        yield* until(Effect.sync(() => bridge.runs.length === 1));
        const [running] = yield* world.connects.running;
        yield* connects(world, bridge, running?.attempt ?? "");
        const [account = ""] = yield* world.accounts;
        const repaired = yield* race({ account }, [referenceAt(began, 3), referenceAt(began, 4)]);
        yield* until(Effect.sync(() => bridge.runs.length === 2));
        expect({ added, repaired, runs: bridge.runs.length }).toEqual({ added: ["AttemptActive", "opening"], repaired: ["AttemptActive", "opening"], runs: 2 });
      }),
    );
  });

  test("is refused when a start without an attempt begins while its record is written", () => {
    const bridge = scriptedBridge();
    return withBridges("start-meanwhile", { relay: bridge }, (world) =>
      Effect.gen(function* () {
        const seen = yield* Effect.all([world.asks(relay, mine), world.asks(relay)], { concurrency: "unbounded" });
        yield* until(Effect.sync(() => bridge.runs.length > 0));
        expect({ seen: seen.map(wordOf), runs: bridge.runs.length, running: (yield* world.connects.running).length }).toEqual({ seen: ["AttemptActive", "opening"], runs: 1, running: 1 });
      }),
    );
  });

  test("names the running one only to an assistant that may follow it", () => {
    const bridge = scriptedBridge();
    return withBridges("start-rival-names", { relay: bridge }, (world) =>
      Effect.gen(function* () {
        const [first, second] = [guestWith("first", []), guestWith("second", [])];
        yield* world.beginsFor(bridge, first, relay, mine);
        const seen = [yield* world.asksFor(first, relay, other), yield* world.asksFor(second, relay, referenceAt(began, 3))];
        expect(seen).toEqual([{ _tag: "AttemptActive", attempt: mine }, { _tag: "AttemptActive" }]);
      }),
    );
  });

  test("is kept with its account, so an assistant that no longer manages the account is refused", () => {
    const bridge = scriptedBridge();
    return withBridges("start-rival-rights", { relay: bridge }, (world) =>
      Effect.gen(function* () {
        const account = yield* repairing(world, bridge);
        const seen = [yield* world.asksFor(guestWith("first", [account]), { account }, other), yield* world.asksFor(guestWith("first", []), { account }, other)];
        expect(seen).toEqual([{ _tag: "AttemptActive" }, { _tag: "GrantDenied" }]);
      }),
    );
  });

  test("still joins the running one when it names no attempt", () => {
    const bridge = scriptedBridge();
    return withBridges("start-joins", { relay: bridge }, (world) =>
      Effect.gen(function* () {
        yield* world.begins(bridge, relay, mine);
        expect(yield* world.start(relay)).toBe(mine);
      }),
    );
  });
});

describe("the time in an attempt", () => {
  test.each([
    [-600_001, "ReceiptUnavailable", 0],
    [-600_000, "opening", 1],
    [-5_000, "opening", 1],
    [60_000, "opening", 1],
    [60_001, "InputInvalid", 0],
  ] as const)("is %i ms beside the clock of an engine that has just started: %s", (offset, word, runs) => {
    const bridge = scriptedBridge();
    return withBridges("start-window", { relay: bridge }, (world) =>
      Effect.gen(function* () {
        const seen = yield* world.asks(relay, referenceAt(began + offset));
        if (runs > 0) yield* until(Effect.sync(() => bridge.runs.length > 0));
        expect({ word: wordOf(seen), runs: bridge.runs.length, running: (yield* world.connects.running).length }).toEqual({ word, runs, running: runs });
      }),
    );
  });

  test("does not end a sign-in that runs on beyond it, and its end can be read for 600 seconds", () => {
    const bridge = scriptedBridge();
    const early = referenceAt(began - 600_000);
    return withBridges("start-receipt", { relay: bridge }, (world) =>
      Effect.gen(function* () {
        yield* world.begins(bridge, relay, early);
        yield* TestClock.adjust(900_000);
        const live = wordOf(yield* world.asks(relay, early));
        const end = yield* connects(world, bridge, early);
        yield* TestClock.adjust(600_000);
        const last = [yield* world.follow(early), yield* world.asks(relay, early)];
        yield* TestClock.adjust(1);
        expect({ live, last, over: [yield* world.follow(early), yield* world.asks(relay, early)], runs: bridge.runs.length }).toEqual({ live: "opening", last: [end, end], over: [gone, gone], runs: 1 });
      }),
    );
  });

  test("opens nothing again when the result is no longer kept but the attempt is still young, nor after that, also in a new engine", async () => {
    const [before, after] = [scriptedBridge(), scriptedBridge()];
    const young = referenceAt(began + 60_000);
    const root = await withBridges("start-young", { relay: before }, (world) =>
      Effect.gen(function* () {
        yield* world.begins(before, relay, young);
        before.last().ends({ _tag: "Unproven", reason: "Unauthenticated" });
        yield* world.word(young, "refused");
        yield* TestClock.adjust(600_001);
        const early = yield* world.asks(relay, young);
        const copy = cutOff(world.root);
        yield* TestClock.adjust(60_000);
        expect({ early, late: yield* world.asks(relay, young) }).toEqual({ early: gone, late: gone });
        return copy;
      }),
    );
    const again = await withBridges("start-young", { relay: after }, (world) => Effect.all([world.asks(relay, young), Effect.andThen(TestClock.adjust(60_000), world.asks(relay, young))]), { root, at: began + 600_001 });
    expect({ again, runs: [before.runs.length, after.runs.length] }).toEqual({ again: [gone, gone], runs: [1, 0] });
  });
});

describe("the record of a start", () => {
  test("is there before the bridge is asked, and leaves once the attempt is too old and its result is no longer kept", () => {
    const root = scratch("start-record");
    const script = scriptedBridge();
    const recorded: Array<unknown> = [];
    const begin: ScriptedBridge["source"]["begin"] = (given) => Effect.andThen(Effect.sync(() => void recorded.push(startsIn(root))), script.source.begin(given));
    const bridge: ScriptedBridge = { ...script, source: { ...script.source, begin } };
    const later = referenceAt(began + 600_001, 2);
    return withBridges(
      "start-record",
      { relay: bridge },
      (world) =>
        Effect.gen(function* () {
          yield* world.begins(bridge, relay, mine);
          yield* world.cancels(mine);
          yield* until(Effect.sync(() => startsIn(root)[0]?.[1] !== null));
          yield* TestClock.adjust(600_001);
          yield* world.begins(bridge, relay, later);
          expect(recorded).toEqual([[[mine, null]], [[later, null]]]);
        }),
      { root },
    );
  });

  test("leaves when the engine opens after both are over", async () => {
    const [before, after] = [scriptedBridge(), scriptedBridge()];
    const root = await withBridges("start-opening", { relay: before }, (world) => Effect.as(Effect.andThen(world.begins(before, relay, mine), Effect.andThen(world.cancels(mine), world.close)), world.root));
    const kept = startsIn(root).length;
    await withBridges("start-opening", { relay: after }, (world) => world.close, { root, at: began + 600_001 });
    expect({ kept, left: startsIn(root).length }).toEqual({ kept: 1, left: 0 });
  });

  test("is there as soon as an assistant has its answer", () => {
    const bridge = scriptedBridge();
    return withBridges("start-answered-guest", { relay: bridge }, (world) =>
      Effect.gen(function* () {
        yield* world.asksFor(guestWith("first", []), relay, mine);
        expect(startsIn(world.root)).toEqual([[mine, null]]);
      }),
    );
  });

  test("is there as soon as the start has answered, and the new account is prepared under the same attempt", () => {
    const bridge = scriptedBridge();
    return withBridges("start-answered", { relay: bridge }, (world) =>
      Effect.gen(function* () {
        yield* world.asks(relay, mine);
        const rows = startsIn(world.root);
        yield* until(Effect.sync(() => bridge.runs.length > 0));
        expect({ rows, prepared: inFenceFile(world.root, "SELECT attempt FROM candidate") }).toEqual({ rows: [[mine, null]], prepared: [[mine]] });
      }),
    );
  });

  test("has no label, site, code, link, page, value or word of the provider", async () => {
    const canary = "canary";
    const text = { _tag: "InputInvalid", details: [{ origin: "provider", text: canary }] } as const;
    const bridge = scriptedBridge({ handlers: { Browser: () => Effect.fail(text) } });
    const given = { ...relay, label: canary, site: `https://${canary}.example/moodle` } as const;
    const [first, root] = await withBridges("start-canary", { relay: bridge }, (world) =>
      Effect.gen(function* () {
        const { run } = yield* world.begins(bridge, given, mine);
        run.offers(codeStep(canary, undefined, `https://school.example/${canary}`));
        const code = yield* world.step(mine);
        run.offers(pinStep());
        const pin = yield* world.step(mine, code);
        const answered = yield* Effect.forkChild(world.answer(mine, pin, { pin: canary }));
        yield* until(Effect.sync(() => run.answers.length > 0));
        run.offers(pageStep(`https://school.example/${canary}`));
        yield* Fiber.join(answered);
        const end = yield* world.word(mine, "InputInvalid");
        yield* world.close;
        return [end, world.root] as const;
      }),
    );
    const rows = JSON.stringify(inFenceFile(root, "SELECT * FROM sign_in_start"));
    const again = await withBridges("start-canary", { relay: scriptedBridge() }, (world) => world.asks(given, mine), { root, at: began + 5_000 });
    expect(first).toEqual(text);
    expect({ held: rows.includes(mine), leaked: rows.includes(canary), again: wordOf(again), told: JSON.stringify(again).includes(canary) }).toEqual({ held: true, leaked: false, again: "InputInvalid", told: false });
  });
});

describe("a cut at any write of the publication", () => {
  const integration = "site";
  const row = { attempt: mine, caller: "owner", arguments: "same", integration, issued: began };
  const cuts: ReadonlyArray<Cut> = ["killBefore", "killAfter"];

  const signedIn = (folder: string, repairs?: SignedIn["repairs"]): SignedIn => ({ session: sessionOf(folder, "new"), isFree: () => true, freed: () => Effect.void, away: (_, work) => work, ...(repairs === undefined ? {} : { repairs }) });

  const walked = async (way: "add" | "add again" | "window" | "bridge") => {
    const repairs = way === "window" || way === "bridge";
    const base = path.join(scratch("start-publication"), "base");
    const made = await engineAt(base);
    const prepared = way === "add" ? undefined : await made.run(made.saved.prepare(integration));
    if (prepared !== undefined) await made.publish(prepared, "ann");
    await made.close();
    const account = prepared?.account ?? null;
    const number = account === null ? 0 : 1;
    const run = async (plan: ReadonlyMap<number, Cut>) => {
      const root = path.join(scratch("start-publication"), "root");
      cpSync(base, root, { recursive: true });
      const { seams, points } = cutting(root, plan);
      const engine = await engineAt(root, seams);
      const work = Effect.gen(function* () {
        yield* engine.stores.ensure;
        yield* Effect.promise(() => engine.inFence((held) => held.startAccepted({ ...row, account: repairs ? account : null, number: repairs ? number : null })));
        if (way === "window" && account !== null) return yield* Effect.asVoid(engine.saved.confirm(account, 1, "several", personOf("ann"), mine));
        const fresh = yield* engine.saved.prepare(integration, undefined, mine);
        signIn(root, fresh.folder, "ann");
        yield* Effect.asVoid(engine.saved.publish(fresh, personOf("ann"), "several", undefined, signedIn(fresh.folder, way === "bridge" && account !== null ? { account, connection: number } : undefined)));
      });
      await engine.run(Effect.exit(work));
      await engine.close();
      const last = await engineAt(root);
      const connection = (await last.known()).find((held) => account === null || held.account === account)?.held?.connection ?? 0;
      const moves = connection - number;
      const result = (await last.inFence((held) => held.start(mine)))?.result?._tag;
      await last.close();
      return { points, agrees: result === undefined || (result === "Connected" ? moves === 1 : moves === 0), moves, result };
    };
    const whole = await run(new Map());
    const plans = whole.points.flatMap((_, at) => cuts.map((cut) => new Map([[at, cut]])));
    const results = [];
    for (const plan of plans) results.push(await run(plan));
    return { agrees: [whole, ...results].every(({ agrees }) => agrees), whole: [whole.result, whole.moves], results: new Set(results.map(({ result }) => result)) };
  };

  type Step = "begins" | "connects" | "connects beside" | "disconnects" | "comes from a later version";

  const ruled = async (way: "window" | "bridge", steps: ReadonlyArray<Step>) => {
    const root = path.join(scratch("start-ruled"), "root");
    const engine = await engineAt(root);
    const prepared = await engine.run(engine.saved.prepare(integration));
    await engine.publish(prepared, "ann");
    const { account } = prepared;
    const numberNow = async () => (await engine.known())[0]?.held?.connection ?? 0;
    await engine.inFence((held) => held.startAccepted({ ...row, account, number: 1 }));
    if (way === "bridge") await engine.run(engine.saved.prepare(integration, undefined, mine));
    for (const step of steps) {
      if (step === "begins") await engine.inFence((held) => (way === "window" ? held.startPublishing(mine, true) : Effect.asVoid(held.rejoined(mine, account, 1, personOf("ann").scope))));
      if (step === "disconnects") await engine.disconnect(account);
      if (step === "connects") await engine.run(Effect.flatMap(engine.registry.connect(account, await numberNow(), "several"), () => Effect.void));
      if (step === "comes from a later version") {
        const accounts = new Database(registryFile(root));
        accounts.run("UPDATE account SET placement = 'moon'");
        accounts.close();
      }
      if (step === "connects beside") await engine.run(engine.saved.confirm(account, await numberNow(), "several", personOf("ann"), other));
    }
    await engine.close();
    const last = await engineAt(root);
    const result = (await last.inFence((held) => held.start(mine)))?.result;
    await last.close();
    return result;
  };

  test.each([
    ["never began to connect", [], "Cancelled"],
    ["never began to connect, while a later repair did", ["connects"], "Cancelled"],
    ["began, but did not connect", ["begins"], "Cancelled"],
    ["began, and the account was disconnected instead", ["begins", "disconnects"], "Cancelled"],
    ["began, and a later repair connected", ["begins", "connects beside"], "Cancelled"],
    ["began, and a later repair connected after a disconnect", ["begins", "disconnects", "connects beside"], "Cancelled"],
    ["connected", ["begins", "connects"], "Connected"],
    ["connected, and the account was disconnected later", ["begins", "connects", "disconnects"], "Failed"],
    ["connected, and a later repair did too", ["begins", "connects", "connects beside"], "Connected"],
  ] as const)("knows of a repair that %s, in a window and at a bridge", async (_, steps, expected) => {
    expect([await ruled("window", steps), await ruled("bridge", steps)]).toMatchObject(["window", "bridge"].map(() => ({ _tag: expected, ...(expected === "Failed" ? { error: { _tag: "OutcomeUnknown" } } : {}) })));
  });

  test("does not know the end of a repair in a window once a later version has changed the account", async () => {
    expect(await ruled("window", ["begins", "connects", "comes from a later version"])).toEqual({ _tag: "Failed", error: { _tag: "OutcomeUnknown" } });
  });

  test.each([
    ["a new account", "add"],
    ["an add for a connected account", "add again"],
    ["a repair in a window", "window"],
    ["a repair at a bridge", "bridge"],
  ] as const)("answers connected if the number of the account moved by one and cancelled if it did not move: %s", async (_, way) => {
    const { agrees, whole, results } = await walked(way);
    expect({ agrees, whole, both: results.has("Connected") && results.has("Cancelled") }).toEqual({ agrees: true, whole: ["Connected", 1], both: true });
  });
});

describe("a repair in a window that is connected, but whose end cannot be stored", () => {
  test("is connected after a restart, and opens no window", async () => {
    const root = scratch("start-window");
    const browser = scriptedBrowser(root);
    const attempt = Bun.randomUUIDv7();
    let isPublishing = false;
    const fixture = writesFail((statement) => {
      isPublishing ||= /^UPDATE sign_in_start SET publishing/u.test(statement);
      return isPublishing && /^INSERT INTO sign_in_start /u.test(statement);
    });
    const first = await connectEngineAt(root, browser, { fixture });
    const account = await connectedAs(first, browser, "ann");
    await first.send({ account, attempt });
    await first.waits(attempt);
    browser.signsIn("ann");
    browser.closes();
    const told = await first.ends(attempt);
    await first.stop();
    const windows = browser.windows.length;
    const second = await connectEngineAt(root, browser);
    const again = await second.send({ account, attempt });
    await second.stop();
    expect({ told, again, opened: browser.windows.length - windows }).toEqual({ told: { error: "StoreLocked" }, again: { state: "connected", attempt, account }, opened: 0 });
  }, 60_000);
});

describe("a sign-in whose account is connected, but whose store opens late", () => {
  test("is connected, its account answers, and the end is kept", async () => {
    const root = scratch("start-opens-late");
    const browser = probedBrowser(root, fixtureRecipe);
    const { windows, signsIn, closes } = browser.scripted;
    const attempt = Bun.randomUUIDv7();
    let [isPublished, failed] = [false, 0];
    const fixture = writesFail((statement) => {
      const isOpening = isPublished && failed === 0 && /^INSERT INTO lifetime /u.test(statement);
      isPublished ||= /^UPDATE candidate SET account/u.test(statement);
      if (isOpening) failed += 1;
      return isOpening;
    });
    const recipes = new Map([[integration, fixtureRecipe]]);
    const first = await connectEngineAt(root, browser, { fixture, recipes });
    await first.send({ integration, attempt });
    await first.waits(attempt);
    signsIn("ann");
    closes();
    const told = await first.ends(attempt);
    const account = (await first.list()).accounts[0]?.selector ?? "";
    const answer = await (await assistantAt(first.target)).outcome("whoami", { account });
    await closeAll();
    await first.stop();
    const opened = windows.length;
    const second = await connectEngineAt(root, browser, { recipes });
    const again = await second.send({ integration, attempt });
    await second.stop();
    const connected = { state: "connected", attempt, account } as const;
    expect({ failed, told, answer, again, opened: windows.length - opened }).toEqual({ failed: 1, told: connected, answer: { id: "ann" }, again: connected, opened: 0 });
  }, 60_000);
});

describe("a repair that an add of the same person ends", () => {
  test.each(["connected", "disconnected"] as const)("is ended by the engine, also after a restart: the account is %s", async (state) => {
    const [before, after] = [scriptedBridge({ accounts: "several" }), scriptedBridge({ accounts: "several" })];
    const first = await withBridges("start-beside", { relay: before }, (world) =>
      Effect.gen(function* () {
        const account = yield* world.connected(before, relay, "ann");
        if (state === "disconnected") yield* world.disconnect(account);
        yield* world.begins(before, { account }, mine);
        const added = yield* world.connected(before, relay, "ann");
        const seen = yield* world.follow(mine);
        yield* world.close;
        return { account, added, seen, root: world.root };
      }),
    );
    const again = await withBridges("start-beside", { relay: after }, (world) => world.asks({ account: first.account }, mine), { root: first.root, at: began + 5_000 });
    expect({ added: first.added, seen: first.seen, again, runs: after.runs.length }).toEqual({ added: first.account, seen: byEngine, again: byEngine, runs: 0 });
  });
});

describe("an attempt of an assistant for a connected account that it does not manage", () => {
  const denied = { _tag: "GrantDenied" } as const;
  const guest = guestWith("work", []);

  test("is denied, and so is the next attempt, which opens nothing", () => {
    const bridge = scriptedBridge({ accounts: "several" });
    return withBridges("start-denied", { relay: bridge }, (world) =>
      Effect.gen(function* () {
        yield* world.connected(bridge, relay, "ann");
        yield* world.beginsFor(bridge, guest, relay, mine);
        bridge.last().ends(ann);
        yield* world.word(mine, "GrantDenied");
        const runs = bridge.runs.length;
        const seen = yield* Effect.all([world.asksFor(guest, relay, mine), world.asksFor(guest, relay, other)]);
        expect({ seen, opened: bridge.runs.length - runs, rows: startsIn(world.root).map(([attempt]) => attempt) }).toEqual({ seen: [denied, denied], opened: 0, rows: [mine] });
      }),
    );
  });

  test("is denied after a restart without the account or its state, and the next attempt opens a sign-in", async () => {
    const [before, after] = [scriptedBridge({ accounts: "several" }), scriptedBridge({ accounts: "several" })];
    const first = await withBridges("start-denied-cut", { relay: before }, (world) =>
      Effect.gen(function* () {
        const account = yield* world.connected(before, relay, "ann");
        yield* world.beginsFor(before, guest, relay, mine);
        before.last().ends(ann);
        yield* world.word(mine, "GrantDenied");
        yield* world.close;
        return { account, root: world.root };
      }),
    );
    const row = JSON.stringify(inFenceFile(first.root, "SELECT * FROM sign_in_start"));
    const seen = await withBridges(
      "start-denied-cut",
      { relay: after },
      (world) =>
        Effect.gen(function* () {
          const told = yield* Effect.all([world.asksFor(guest, relay, mine), world.followsFor(guest, mine)]);
          const opened = after.runs.length;
          yield* world.beginsFor(after, guest, relay, other);
          return { told, opened, next: after.runs.length };
        }),
      { root: first.root, at: began + 5_000 },
    );
    expect({ seen, named: row.includes(first.account), isKept: row.includes(mine) }).toEqual({ seen: { told: [denied, denied], opened: 0, next: 1 }, named: false, isKept: true });
  });
});
