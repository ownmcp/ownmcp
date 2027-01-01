import { describe, expect, test } from "bun:test";
import { Effect, Fiber, Redacted } from "effect";
import { TestClock } from "effect/testing";
import { codeStep, pageStep, type ScriptedBridge, scriptedBridge, settled, stepOf, type StepsWorld, until, withBridges, wordOf } from "../test/scripted-steps.ts";
import type { StepHandler, StepOutcome } from "./sign-in-steps.ts";

const proven = { _tag: "Proven" as const, identity: { authority: "relay.example", subject: "ann" } };

const closesSlowly = (order: Array<string>, outcome: Effect.Effect<StepOutcome> = Effect.never) => {
  const raised: Array<number> = [];
  const handler: StepHandler = ({ offer: { offer } }) =>
    Effect.gen(function* () {
      order.push(`window ${offer} opens`);
      yield* Effect.addFinalizer(() => Effect.andThen(Effect.sleep(2_000), Effect.sync(() => void order.push(`window ${offer} closes`))));
      return { raise: Effect.sync(() => void raised.push(offer)), outcome };
    });
  return { raised, handler };
};

const inWindow = <A>(label: string, body: (world: StepsWorld & { readonly bridge: ScriptedBridge; readonly order: Array<string>; readonly raised: Array<number>; readonly attempt: string; readonly shown: string; readonly run: ReturnType<ScriptedBridge["last"]> }) => Effect.Effect<A, never>) => {
  const order: Array<string> = [];
  const { handler, raised } = closesSlowly(order);
  const bridge = scriptedBridge({ accounts: "several", handlers: { Browser: handler }, order });
  return withBridges(label, { relay: bridge }, (world) =>
    Effect.gen(function* () {
      const { attempt, run } = yield* world.begins(bridge, { integration: "relay" });
      run.offers(pageStep());
      const shown = yield* world.step(attempt);
      yield* until(Effect.sync(() => order.includes("window 0 opens")));
      yield* settled;
      return yield* body({ ...world, bridge, order, raised, attempt, shown, run });
    }),
  );
};

describe("a window of a step that takes two seconds to close", () => {
  test.each([
    ["a cancel", "cancelled", ({ connects, attempt }) => Effect.asVoid(Effect.orDie(connects.cancel(attempt)))],
    ["the end of the time", "expired", () => TestClock.adjust(3_000_000)],
    ["a worker that stopped", "SessionUnavailable", ({ run }) => Effect.sync(() => run.ends({ _tag: "Stopped" }))],
    ["a proof", "connected", ({ run }) => Effect.sync(() => run.ends(proven))],
  ] as const satisfies ReadonlyArray<readonly [string, string, (world: Pick<StepsWorld, "connects"> & { readonly attempt: string; readonly run: ReturnType<ScriptedBridge["last"]> }) => Effect.Effect<void>]>)("holds back no answer after %s (%s), and the next attempt opens once it is closed", (_, word, ends) =>
    inWindow("window-ends", (world) =>
      Effect.gen(function* () {
        const { order, attempt, start, follow, bridge } = world;
        yield* ends(world);
        yield* world.word(attempt, word);
        const again = yield* Effect.orDie(start({ integration: "relay" }));
        yield* settled;
        const waiting = [wordOf(yield* follow(again)), bridge.runs.length, [...order]];
        yield* TestClock.adjust(2_000);
        yield* until(Effect.sync(() => bridge.runs.length === 2));
        const isPublished = word === "connected";
        const ended = isPublished ? ["source closes", "window 0 closes"] : ["window 0 closes", "source closes"];
        expect({ waiting, order }).toEqual({ waiting: ["opening", 1, ["source opens", "window 0 opens", ...(isPublished ? ["source closes"] : [])]], order: ["source opens", "window 0 opens", ...ended, "source opens"] });
      }),
    ),
  );

  test("holds back no new step, and the window of that step opens once the former one is closed", () =>
    inWindow("window-next", ({ order, raised, attempt, shown, run, step, connects }) =>
      Effect.gen(function* () {
        run.offers(pageStep());
        const next = yield* step(attempt, shown);
        yield* settled;
        const before = [[...order], wordOf(yield* Effect.orDie(connects.present(attempt, next))), [...raised]];
        yield* TestClock.adjust(2_000);
        yield* until(Effect.sync(() => order.includes("window 1 opens")));
        yield* settled;
        yield* Effect.orDie(connects.present(attempt, next));
        expect({ before, order, raised }).toEqual({ before: [["source opens", "window 0 opens"], "step", []], order: ["source opens", "window 0 opens", "window 0 closes", "window 1 opens"], raised: [1] });
      }),
    ));

  test("is closed when the bridge takes the step back", () =>
    inWindow("window-withdrawn", ({ order, attempt, run, word }) =>
      Effect.gen(function* () {
        run.withdraws();
        yield* word(attempt, "checking");
        yield* settled;
        yield* TestClock.adjust(2_000);
        yield* settled;
        expect(order).toEqual(["source opens", "window 0 opens", "window 0 closes"]);
      }),
    ));

  test("is closed before the engine is gone", () =>
    inWindow("window-stop", ({ order, close }) =>
      Effect.gen(function* () {
        const closing = yield* Effect.forkChild(close);
        yield* settled;
        const open = closing.pollUnsafe() === undefined;
        yield* TestClock.adjust(2_000);
        yield* Fiber.join(closing);
        expect({ open, order }).toEqual({ open: true, order: ["source opens", "window 0 opens", "window 0 closes", "source closes"] });
      }),
    ));
});

describe("a window of a step", () => {
  test("comes to the front for its own step alone, and a step without a window answers with the state", () =>
    inWindow("window-raise", ({ raised, attempt, shown, run, step, connects }) =>
      Effect.gen(function* () {
        const states = [wordOf(yield* Effect.orDie(connects.present(attempt)))];
        run.offers(codeStep("c-1"));
        const code = yield* step(attempt, shown);
        const replaced = yield* Effect.orDie(Effect.flip(connects.present(attempt, shown)));
        states.push(wordOf(yield* Effect.orDie(connects.present(attempt))), wordOf(yield* Effect.orDie(connects.present(attempt, code))));
        expect({ states, replaced, raised }).toEqual({ states: ["step", "step", "step"], replaced: expect.objectContaining({ _tag: "InputInvalid", paths: ["/step"] }), raised: [0] });
      }),
    ));

  test.each([
    ["refused", { _tag: "Refused", reason: "noKey" }, { state: "refused", reason: "noKey" }, "refused"],
    ["cancelled on the page", { _tag: "Cancelled", by: "site" }, { state: "cancelled", by: "site" }, "cancelled"],
    ["without Chrome", { _tag: "Failed", error: { _tag: "BrowserMissing", reason: "absent" } }, { _tag: "BrowserMissing", reason: "absent" }, "interrupted"],
  ] as const)("ends the attempt while the bridge still waits: %s. The bridge hears it after that and changes nothing", (_, outcome, expected, cause) => {
    const bridge = scriptedBridge({ handlers: { Browser: () => Effect.succeed({ outcome: Effect.succeed(outcome) }) } });
    return withBridges("window-outcome", { relay: bridge }, ({ begins, reaches, follow }) =>
      Effect.gen(function* () {
        const { attempt, run } = yield* begins(bridge, { integration: "relay" });
        run.offers(pageStep());
        const ended = yield* reaches(attempt, (seen) => !["opening", "step"].includes(wordOf(seen)));
        yield* until(Effect.sync(() => run.closed));
        expect({ ended, later: yield* follow(attempt), told: run.told }).toEqual({ ended: expect.objectContaining(expected), later: ended, told: [{ offer: 0, cause, seen: wordOf(ended) }] });
      }),
    );
  });

  test("stays where it is once its step is over", () => {
    let raised = 0;
    const bridge = scriptedBridge({ handlers: { Browser: () => Effect.succeed({ raise: Effect.sync(() => void (raised += 1)), outcome: Effect.succeed({ _tag: "Address", address: Redacted.make("schoolapp://back") }) }) } });
    return withBridges("window-over", { relay: bridge }, ({ begins, connects, word }) =>
      Effect.gen(function* () {
        const { attempt, run } = yield* begins(bridge, { integration: "relay" });
        run.offers(pageStep());
        yield* word(attempt, "checking");
        expect({ state: wordOf(yield* connects.present(attempt)), raised }).toEqual({ state: "checking", raised: 0 });
      }),
    );
  });

  test("gives the returned address to the bridge alone, and a handler that breaks leaves no word of it", () => {
    const address = "schoolapp://token=canary-address";
    let breaks = false;
    const bridge = scriptedBridge({ handlers: { Browser: () => (breaks ? Effect.die(new Error(address)) : Effect.succeed({ outcome: Effect.succeed({ _tag: "Address" as const, address: Redacted.make(address) }) })) } });
    return withBridges("window-address", { relay: bridge }, ({ begins, connects, word, step, logs }) =>
      Effect.gen(function* () {
        const { attempt, run } = yield* begins(bridge, { integration: "relay" });
        run.offers(pageStep());
        const checking = yield* word(attempt, "checking");
        yield* until(Effect.sync(() => run.answers.length > 0));
        breaks = true;
        run.offers(pageStep());
        const ended = yield* word(attempt, "SessionUnavailable");
        const again = yield* begins(bridge, { integration: "relay" });
        again.run.offers(codeStep("c-1"));
        yield* step(again.attempt);
        const text = `${Bun.inspect([checking, ended, yield* connects.running], { depth: 20 })}${logs.join("\n")}`;
        expect({ answers: run.answers, kind: stepOf(checking)?.kind, leaked: text.includes("canary") }).toEqual({ answers: [[0, address]], kind: "browser", leaked: false });
      }),
    );
  });
});

describe("a cancel and a proof", () => {
  test.each(["cancel first", "proof first", "at once"] as const)("count in the order in which they come: %s", (order) => {
    const bridge = scriptedBridge();
    return withBridges("window-order", { relay: bridge }, ({ begins, connects, step, word, follow, accounts }) =>
      Effect.gen(function* () {
        const { attempt, run } = yield* begins(bridge, { integration: "relay" });
        run.offers(codeStep("c-1"));
        yield* step(attempt);
        if (order !== "cancel first") run.ends(proven);
        if (order === "proof first") yield* word(attempt, "connected");
        yield* connects.cancel(attempt);
        if (order === "cancel first") run.ends(proven);
        yield* until(Effect.sync(() => run.closed));
        const ended = wordOf(yield* follow(attempt));
        const count = (yield* accounts).length;
        expect(order === "at once" ? count : [ended, count]).toEqual(order === "at once" ? (ended === "connected" ? 1 : 0) : order === "proof first" ? ["connected", 1] : ["cancelled", 0]);
      }),
    );
  });
});

test("a bridge that never takes the end of an expired step holds the next sign-in for five seconds", () => {
  const bridge = scriptedBridge({ instead: { over: () => Effect.never } });
  return withBridges("window-silent", { relay: bridge }, ({ begins, step, start, word }) =>
    Effect.gen(function* () {
      const { attempt, run } = yield* begins(bridge, { integration: "relay" });
      run.offers(codeStep("c-1", 1));
      yield* step(attempt);
      yield* settled;
      yield* TestClock.adjust(6_000);
      yield* word(attempt, "expired");
      yield* settled;
      yield* start({ integration: "relay" });
      yield* TestClock.adjust(4_999);
      yield* settled;
      const before = bridge.runs.length;
      yield* TestClock.adjust(1);
      yield* until(Effect.sync(() => bridge.runs.length === 2));
      expect(before).toBe(1);
    }),
  );
});
