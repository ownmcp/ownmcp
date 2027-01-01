import { describe, expect, test } from "bun:test";
import { cpSync } from "node:fs";
import path from "node:path";
import { DateTime, Duration, Effect, Fiber, Latch } from "effect";
import { TestClock } from "effect/testing";
import { scratch } from "../test/harness.ts";
import { type Cut, cutting, engineAt, inFenceFile, personOf, signIn } from "../test/saved-accounts.ts";
import { began, codeStep, guestWith, pageStep, pinStep, type ScriptedBridge, scriptedBridge, type Seen, type StepsWorld, until, withBridges, wordOf } from "../test/scripted-steps.ts";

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

  const walked = async (repairs: boolean) => {
    const base = path.join(scratch("start-publication"), "base");
    const made = await engineAt(base);
    const prepared = repairs ? await made.run(made.saved.prepare(integration)) : undefined;
    if (prepared !== undefined) await made.publish(prepared, "ann");
    await made.close();
    const account = prepared?.account ?? null;
    const run = async (plan: ReadonlyMap<number, Cut>) => {
      const root = path.join(scratch("start-publication"), "root");
      cpSync(base, root, { recursive: true });
      const { seams, points } = cutting(root, plan);
      const engine = await engineAt(root, seams);
      const work = Effect.gen(function* () {
        yield* engine.stores.ensure;
        yield* Effect.promise(() => engine.inFence((held) => held.startAccepted({ ...row, account, number: account === null ? null : 1 })));
        if (account !== null) return yield* Effect.asVoid(engine.saved.confirm(account, 1, "several", personOf("ann")));
        const fresh = yield* engine.saved.prepare(integration, undefined, mine);
        signIn(root, fresh.folder, "ann");
        yield* Effect.asVoid(engine.saved.publish(fresh, personOf("ann"), "several"));
      });
      await engine.run(Effect.exit(work));
      await engine.close();
      const last = await engineAt(root);
      const connection = (await last.known()).find((held) => account === null || held.account === account)?.held?.connection ?? 0;
      const result = (await last.inFence((held) => held.start(mine)))?.result?._tag;
      await last.close();
      return { points, agrees: result === undefined || (result === "Connected") === (connection === (account === null ? 1 : 2)), result };
    };
    const whole = await run(new Map());
    const plans = whole.points.flatMap((_, at) => cuts.map((cut) => new Map([[at, cut]])));
    const results = [];
    for (const plan of plans) results.push(await run(plan));
    return { agrees: [whole, ...results].every(({ agrees }) => agrees), whole: whole.result, results: new Set(results.map(({ result }) => result)) };
  };

  test.each([["a new account", false], ["a repair", true]] as const)("answers connected if the account is connected and cancelled if not: %s", async (_, repairs) => {
    const { agrees, whole, results } = await walked(repairs);
    expect({ agrees, whole, both: results.has("Connected") && results.has("Cancelled") }).toEqual({ agrees: true, whole: "Connected", both: true });
  });
});
