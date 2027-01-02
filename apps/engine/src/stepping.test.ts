import { describe, expect, test } from "bun:test";
import { DateTime, Duration, Effect, Fiber, Redacted, References } from "effect";
import { TestClock } from "effect/testing";
import { integration } from "../test/platform-engine.ts";
import { began, codeStep, numberStep, pageStep, pinStep, scriptedBridge, type Seen, settled, stepOf, typedCodeStep, until, withBridges, withWays, wordOf } from "../test/scripted-steps.ts";

const proven = (subject = "ann") => ({ _tag: "Proven" as const, identity: { authority: "relay.example", subject } });

describe("a person who signs in step by step", () => {
  test("sees each new code at once, types a PIN and is connected, and each step has an id of its own", () => {
    const bridge = scriptedBridge();
    return withBridges("steps-codes", { relay: bridge }, ({ begins, connects, follow, step, answer, word }) =>
      Effect.gen(function* () {
        const { attempt, run } = yield* begins(bridge, { integration: "relay", label: "Work" });
        const ids: Array<string> = [];
        const changes: Array<string> = [];
        for (const offered of [codeStep("c-1"), codeStep("c-2"), codeStep("c-3"), pinStep()]) {
          const known = ids.at(-1);
          const following = yield* Effect.forkChild(follow(attempt, known === undefined ? "opening" : "step", known));
          yield* settled;
          run.offers(offered);
          changes.push(wordOf(yield* Fiber.join(following)));
          ids.push(yield* step(attempt, known));
        }
        const answering = yield* Effect.forkChild(answer(attempt, ids.at(-1) ?? "", { pin: "1234" }));
        yield* until(Effect.sync(() => run.answers.length > 0));
        run.ends(proven());
        yield* Fiber.join(answering);
        expect({ changes, ids: new Set(ids).size, answers: run.answers, ended: wordOf(yield* word(attempt, "connected")), running: yield* connects.running }).toEqual({ changes: ["step", "step", "step", "step"], ids: 4, answers: [[3, { pin: "1234" }]], ended: "connected", running: [] });
      }),
    );
  });

  test("has a follow that knows the step open for 25 seconds, and starts no second attempt", () => {
    const bridge = scriptedBridge();
    return withBridges("steps-wait", { relay: bridge }, ({ begins, follow, step, start }) =>
      Effect.gen(function* () {
        const { attempt, run } = yield* begins(bridge, { integration: "relay" });
        run.offers(codeStep("c-1"));
        const known = yield* step(attempt);
        const following = yield* Effect.forkChild(follow(attempt, "step", known));
        yield* settled;
        yield* TestClock.adjust(24_999);
        const open = following.pollUnsafe() === undefined;
        yield* TestClock.adjust(1);
        const seen = yield* Fiber.join(following);
        expect({ open, same: stepOf(seen)?.id === known, again: (yield* start({ integration: "relay" })) === attempt, runs: bridge.runs.length, told: run.told }).toEqual({ open: true, same: true, again: true, runs: 1, told: [] });
      }),
    );
  });

  test("gives one value for one step, and a used, a replaced and a shown step refuse a value", () => {
    const bridge = scriptedBridge();
    return withBridges("steps-once", { relay: bridge }, ({ begins, follow, step, answer, word }) =>
      Effect.gen(function* () {
        const { attempt, run } = yield* begins(bridge, { integration: "relay" });
        const submits = (id: string) =>
          Effect.gen(function* () {
            return [wordOf(yield* follow(attempt, undefined, id)), wordOf(yield* answer(attempt, id, { pin: "1234" }))];
          });
        run.offers(codeStep("c-1"));
        const shown = yield* step(attempt);
        const onShown = yield* submits(shown);
        run.offers(pinStep());
        const replaced = yield* step(attempt, shown);
        run.offers(pinStep());
        const open = yield* step(attempt, replaced);
        const onReplaced = yield* submits(replaced);
        const asks = wordOf(yield* follow(attempt, undefined, open));
        const wrongNames = [wordOf(yield* answer(attempt, open, {})), wordOf(yield* answer(attempt, open, { pin: "1", code: "2" })), wordOf(yield* answer(attempt, open, { code: "2" }))];
        const first = yield* Effect.forkChild(answer(attempt, open, { pin: "first" }));
        yield* word(attempt, "checking");
        const onUsed = yield* submits(open);
        run.offers(pinStep(true));
        const after = yield* Fiber.join(first);
        const refuses = ["InputInvalid", "InputInvalid"];
        expect({ onShown, onReplaced, asks, wrongNames, onUsed, after: stepOf(after), answers: run.answers }).toEqual({
          onShown: refuses,
          onReplaced: refuses,
          asks: "step",
          wrongNames: ["InputInvalid", "InputInvalid", "InputInvalid"],
          onUsed: refuses,
          after: expect.objectContaining({ kind: "input", refused: true }),
          answers: [[2, { pin: "first" }]],
        });
      }),
    );
  });

  test("gives the bridge a phone number as a plus and digits alone, and a field of an unknown kind takes any text", () => {
    const bridge = scriptedBridge();
    return withBridges("steps-number", { relay: bridge }, ({ begins, step, answer, word }) =>
      Effect.gen(function* () {
        const { attempt, run } = yield* begins(bridge, { integration: "relay" });
        run.offers(numberStep());
        const asks = yield* step(attempt);
        const refused = yield* Effect.forEach(["4155550132", "+1 415 555 0132", "0014155550132", "+1415x", "+", ""], (number) => Effect.map(answer(attempt, asks, { number }), wordOf));
        const given = yield* Effect.forkChild(answer(attempt, asks, { number: "+14155550132" }));
        yield* word(attempt, "checking");
        run.offers(numberStep("extension"));
        const unknown = stepOf(yield* Fiber.join(given));
        yield* Effect.forkChild(answer(attempt, yield* step(attempt, asks), { number: "12 a" }));
        yield* word(attempt, "checking");
        expect({ refused, unknown, answers: run.answers }).toEqual({
          refused: Array.from({ length: 6 }, () => "InputInvalid"),
          unknown: expect.objectContaining({ fields: [{ name: "number", label: "Phone number", secret: false, kind: "extension" }] }),
          answers: [
            [0, { number: "+14155550132" }],
            [1, { number: "12 a" }],
          ],
        });
      }),
    );
  });

  test("gives the bridge a code of known length as its digits alone, and a code of unknown length as the person typed it", () => {
    const bridge = scriptedBridge();
    return withBridges("steps-code", { relay: bridge }, ({ begins, follow, step, answer, word }) =>
      Effect.gen(function* () {
        const { attempt, run } = yield* begins(bridge, { integration: "relay" });
        run.offers(typedCodeStep(5));
        const asks = yield* step(attempt);
        const shown = stepOf(yield* follow(attempt));
        const refused = yield* Effect.forEach(["4719", "471923", "47-19", "4719a", "47192\n", "４７１９２", ""], (code) => Effect.map(answer(attempt, asks, { code }), wordOf));
        const given = yield* Effect.forkChild(answer(attempt, asks, { code: "47192" }));
        yield* word(attempt, "checking");
        run.offers(typedCodeStep());
        yield* Fiber.join(given);
        yield* Effect.forkChild(answer(attempt, yield* step(attempt, asks), { code: "blue-7" }));
        yield* word(attempt, "checking");
        expect({ shown, refused, answers: run.answers }).toEqual({
          shown: expect.objectContaining({ fields: [{ name: "code", label: "Code", secret: false, kind: "code", length: 5 }] }),
          refused: Array.from({ length: 7 }, () => "InputInvalid"),
          answers: [
            [0, { code: "47192" }],
            [1, { code: "blue-7" }],
          ],
        });
      }),
    );
  });

  test("who sends two values at once gives the bridge one of them, and the other one is refused", () => {
    const bridge = scriptedBridge();
    return withBridges("steps-twice", { relay: bridge }, ({ begins, step, answer }) =>
      Effect.gen(function* () {
        const { attempt, run } = yield* begins(bridge, { integration: "relay" });
        run.offers(pinStep());
        const open = yield* step(attempt);
        const pins = ["first", "second"];
        const answering = yield* Effect.forkChild(Effect.forEach(pins, (pin) => answer(attempt, open, { pin }), { concurrency: "unbounded" }).pipe(Effect.provideService(References.MaxOpsBeforeYield, 1)));
        yield* until(Effect.sync(() => run.answers.length > 0));
        run.ends({ _tag: "Unproven", reason: "Unauthenticated" });
        const words = (yield* Fiber.join(answering)).map(wordOf);
        const taken = pins.filter((_, at) => words[at] !== "InputInvalid").map((pin) => [0, { pin }] as const);
        expect({ words: words.toSorted(), answers: run.answers }).toEqual({ words: ["InputInvalid", "refused"], answers: taken });
      }),
    );
  });

  test("whose value is being checked keeps its step, and no step after the proof", () => {
    const bridge = scriptedBridge();
    return withBridges("steps-checking", { relay: bridge }, ({ begins, connects, follow, step, answer, word, registry }) =>
      Effect.gen(function* () {
        const { attempt, run } = yield* begins(bridge, { integration: "relay" });
        run.offers(pinStep());
        const asked = yield* step(attempt);
        const answering = yield* Effect.forkChild(answer(attempt, asked, { pin: "1234" }));
        const checking = yield* word(attempt, "checking");
        const knowing = yield* Effect.forkChild(follow(attempt, "checking", asked));
        const unknowing = yield* follow(attempt, "checking");
        yield* settled;
        const open = knowing.pollUnsafe() === undefined;
        run.offers(codeStep("c-2"));
        const moved = wordOf(yield* Fiber.join(knowing));
        yield* Fiber.join(answering);
        const shown = yield* step(attempt, asked);
        run.withdraws();
        const withdrawn = yield* word(attempt, "checking");
        const seen: Array<unknown> = [];
        const watching = yield* Effect.forkChild(
          Effect.gen(function* () {
            for (let state = yield* follow(attempt, "checking", shown); ; state = yield* follow(attempt, "checking")) {
              seen.push([wordOf(state), stepOf(state)?.id]);
              if (wordOf(state) !== "checking") return;
            }
          }),
        );
        yield* settled;
        run.ends(proven());
        yield* Fiber.join(watching);
        expect({ checking: stepOf(checking)?.id === asked, unknowing: stepOf(unknowing)?.id === asked, open, moved, withdrawn: stepOf(withdrawn)?.id === shown, rows: (yield* registry.known).length, running: yield* connects.running }).toEqual({ checking: true, unknowing: true, open: true, moved: "step", withdrawn: true, rows: 1, running: [] });
        expect(seen.at(-1)).toEqual(["connected", undefined]);
        expect(seen.slice(0, -1).every((state) => JSON.stringify(state) === JSON.stringify(["checking", undefined]))).toBe(true);
      }),
    );
  });
});

describe("a person who picks another way to sign in", () => {
  const cutoffIn = (seen: Seen) => ("state" in seen && seen.state === "step" ? DateTime.toEpochMillis(seen.cutoff.at) : undefined);

  test("leaves the code behind, gets the first step of that way, and the time of the whole attempt stays", () => {
    const bridge = scriptedBridge();
    return withBridges("ways-picked", { relay: bridge }, ({ begins, follow, step, choose, code, word }) =>
      Effect.gen(function* () {
        const { attempt, run } = yield* begins(bridge, { integration: "relay" });
        run.offers(withWays(codeStep("c-1"), "number"));
        const shown = yield* step(attempt);
        const before = yield* follow(attempt);
        yield* TestClock.adjust(60_000);
        const choosing = yield* Effect.forkChild(choose(attempt, shown, "number"));
        yield* until(Effect.sync(() => run.answers.length > 0));
        const between = { word: wordOf(yield* word(attempt, "checking")), code: yield* code(attempt, shown) };
        run.offers(withWays(pinStep(), "code"));
        const after = yield* Fiber.join(choosing);
        expect({ ways: stepOf(before)?.ways, between, answers: run.answers, after: stepOf(after), cutoffs: new Set([cutoffIn(before), cutoffIn(after)]).size }).toEqual({
          ways: [{ id: "number", label: "Use the number instead" }],
          between: { word: "checking", code: "InputInvalid" },
          answers: [[0, "way number"]],
          after: expect.objectContaining({ kind: "input", ways: [{ id: "code", label: "Use the code instead" }] }),
          cutoffs: 1,
        });
      }),
    );
  });

  test("closes the page of the step before", () => {
    const pages: Array<string> = [];
    const opens = Effect.acquireRelease(Effect.sync(() => pages.push("open")), () => Effect.sync(() => pages.push("closed")));
    const bridge = scriptedBridge({ handlers: { Browser: () => Effect.as(opens, { outcome: Effect.never }) } });
    return withBridges("ways-page", { relay: bridge }, ({ begins, step, choose }) =>
      Effect.gen(function* () {
        const { attempt, run } = yield* begins(bridge, { integration: "relay" });
        run.offers(withWays(pageStep(), "code"));
        const page = yield* step(attempt);
        yield* until(Effect.sync(() => pages.length === 1));
        const choosing = yield* Effect.forkChild(choose(attempt, page, "code"));
        yield* until(Effect.sync(() => pages.length === 2));
        run.offers(codeStep("c-1"));
        expect({ pages, after: stepOf(yield* Fiber.join(choosing))?.kind }).toEqual({ pages: ["open", "closed"], after: "display" });
      }),
    );
  });

  test("sees the present state after a choice that comes too late, and a way of another step is refused", () => {
    const bridge = scriptedBridge();
    return withBridges("ways-late", { relay: bridge }, ({ begins, step, choose, cancels }) =>
      Effect.gen(function* () {
        const { attempt, run } = yield* begins(bridge, { integration: "relay" });
        run.offers(withWays(codeStep("c-1"), "number"));
        const first = yield* step(attempt);
        run.offers(withWays(codeStep("c-2"), "number"));
        const second = yield* step(attempt, first);
        const late = stepOf(yield* choose(attempt, first, "number"))?.id;
        const other = wordOf(yield* choose(attempt, second, "code"));
        yield* cancels(attempt);
        expect({ late, other, ended: wordOf(yield* choose(attempt, second, "number")), answers: run.answers }).toEqual({ late: second, other: "InputInvalid", ended: "cancelled", answers: [] });
      }),
    );
  });
});

describe("the time of a code", () => {
  const codeOver = (after: number, next: "another code" | "nothing") => {
    const bridge = scriptedBridge();
    return withBridges("steps-expiry", { relay: bridge }, ({ begins, follow, step, code }) =>
      Effect.gen(function* () {
        const { attempt, run } = yield* begins(bridge, { integration: "relay" });
        run.offers(codeStep("c-1", 60, "https://school.example/link"));
        const shown = yield* step(attempt);
        const before = [yield* follow(attempt), yield* code(attempt, shown)];
        yield* TestClock.adjust(60_000);
        const at = [yield* follow(attempt), yield* code(attempt, shown)];
        yield* TestClock.adjust(after);
        const told = [...run.told];
        if (next === "another code") run.offers(codeStep("c-2"));
        else yield* TestClock.adjust(5_000 - after);
        yield* settled;
        return { shown, before, at, told, after: yield* follow(attempt), run };
      }),
    );
  };

  test("leaves the view at its end, and a new code one second later goes on", async () => {
    const { shown, before, at, told, after, run } = await codeOver(1_000, "another code");
    const cutoff = (seconds: number) => expect.objectContaining({ state: "step", step: expect.objectContaining({ id: shown, kind: "display" }), cutoff: { at: DateTime.makeUnsafe(began + 60_000), seconds, source: "provider" } });
    expect({ before, at, told, after: wordOf(after), renewed: stepOf(after)?.id !== shown, toldLater: run.told }).toEqual({ before: [cutoff(60), { code: { qr: "c-1" }, open: "https://school.example/link" }], at: [cutoff(0), "InputInvalid"], told: [], after: "step", renewed: true, toldLater: [] });
  });

  test("without a new code ends the attempt after five seconds, and the bridge hears it after that", async () => {
    const { told, after, run } = await codeOver(4_999, "nothing");
    expect({ told, after, toldLater: run.told, closed: run.closed }).toEqual({ told: [], after: expect.objectContaining({ state: "expired", source: "provider" }), toldLater: [{ offer: 0, cause: "expired", seen: "expired" }], closed: true });
  });

  test("is the end of a code that the person types too: five seconds after it the attempt ends", () => {
    const bridge = scriptedBridge();
    return withBridges("steps-typed-expiry", { relay: bridge }, ({ begins, follow, step }) =>
      Effect.gen(function* () {
        const { attempt, run } = yield* begins(bridge, { integration: "relay" });
        run.offers(typedCodeStep(5, 60));
        yield* step(attempt);
        const before = yield* follow(attempt);
        yield* TestClock.adjust(64_999);
        yield* settled;
        const last = wordOf(yield* follow(attempt));
        yield* TestClock.adjust(1);
        yield* settled;
        expect({ before, last, after: yield* follow(attempt), told: run.told }).toEqual({
          before: expect.objectContaining({ state: "step", cutoff: { at: DateTime.makeUnsafe(began + 60_000), seconds: 60, source: "provider" } }),
          last: "step",
          after: expect.objectContaining({ state: "expired", source: "provider" }),
          told: [{ offer: 0, cause: "expired", seen: "expired" }],
        });
      }),
    );
  });

  test("stops for a typed code once the person has sent it, and the answer 12 seconds after its end counts", () => {
    const bridge = scriptedBridge();
    return withBridges("steps-typed-sent", { relay: bridge }, ({ begins, step, answer, word }) =>
      Effect.gen(function* () {
        const { attempt, run } = yield* begins(bridge, { integration: "relay" });
        run.offers(typedCodeStep(5, 60));
        const shown = yield* step(attempt);
        yield* TestClock.adjust(59_000);
        const given = yield* Effect.forkChild(answer(attempt, shown, { code: "47192" }));
        yield* word(attempt, "checking");
        yield* TestClock.adjust(13_000);
        run.offers(pinStep());
        const after = stepOf(yield* Fiber.join(given));
        expect({ after, answers: run.answers, told: run.told }).toEqual({ after: expect.objectContaining({ fields: [expect.objectContaining({ name: "pin" })] }), answers: [[0, { code: "47192" }]], told: [] });
      }),
    );
  });

  test.each([["one second before", 59_000], ["three seconds after", 63_000]] as const)("stops when the bridge takes the code back %s its end (%i ms), and a proof 12 seconds later connects", (_, taken) => {
    const bridge = scriptedBridge();
    return withBridges("steps-withdrawn", { relay: bridge }, ({ begins, follow, step, code, answer, word }) =>
      Effect.gen(function* () {
        const { attempt, run } = yield* begins(bridge, { integration: "relay" });
        run.offers(codeStep("c-1", 60));
        const shown = yield* step(attempt);
        yield* TestClock.adjust(taken);
        run.withdraws();
        const checking = yield* word(attempt, "checking");
        const gone = [yield* code(attempt, shown), wordOf(yield* answer(attempt, shown, { pin: "1" }))];
        yield* settled;
        yield* TestClock.adjust(12_000);
        const still = wordOf(yield* follow(attempt));
        run.ends(proven());
        expect({ step: stepOf(checking)?.id === shown, gone, still, ended: wordOf(yield* word(attempt, "connected")), told: run.told }).toEqual({ step: true, gone: ["InputInvalid", "InputInvalid"], still: "checking", ended: "connected", told: [] });
      }),
    );
  });

  test("never moves the 3,000 seconds of the whole attempt, which count from the first step", () => {
    const bridge = scriptedBridge();
    return withBridges("steps-cutoff", { relay: bridge }, ({ begins, follow, step }) =>
      Effect.gen(function* () {
        const { attempt, run } = yield* begins(bridge, { integration: "relay" });
        yield* TestClock.adjust(20_000);
        run.offers(codeStep("c-1"));
        const first = yield* step(attempt);
        yield* TestClock.adjust(2_000_000);
        run.offers(codeStep("c-2", 9_000));
        yield* step(attempt, first);
        const seen = yield* follow(attempt);
        yield* settled;
        yield* TestClock.adjust(999_999);
        const before = wordOf(yield* follow(attempt));
        yield* TestClock.adjust(1);
        yield* settled;
        expect({ cutoff: "cutoff" in seen ? seen.cutoff : undefined, before, after: yield* follow(attempt), told: run.told }).toEqual({
          cutoff: { at: DateTime.makeUnsafe(began + 3_020_000), seconds: 1_000, source: "engine" },
          before: "step",
          after: { state: "expired", attempt, source: "engine" },
          told: [{ offer: 1, cause: "cutoff", seen: "expired" }],
        });
      }),
    );
  });
});

describe("the end that a bridge reports", () => {
  test.each([
    ["Unauthenticated", { _tag: "Unproven", reason: "Unauthenticated" }, { state: "refused" }],
    ["Transport", { _tag: "Unproven", reason: "Transport" }, { _tag: "NetworkUnavailable" }],
    ["PlatformUnavailable", { _tag: "Unproven", reason: "PlatformUnavailable" }, { _tag: "NetworkUnavailable" }],
    ["InvalidResponse", { _tag: "Unproven", reason: "InvalidResponse" }, { _tag: "SessionUnavailable", signIn: true }],
    ["an expired wait", { _tag: "WaitEnded", cause: "expired" }, { state: "expired", source: "provider" }],
    ["a wait that was cut off", { _tag: "WaitEnded", cause: "cutoff" }, { state: "expired", source: "engine" }],
    ["a cancelled wait", { _tag: "WaitEnded", cause: "cancelled" }, { state: "cancelled", by: "engine" }],
    ["a worker that stopped", { _tag: "Stopped" }, { _tag: "SessionUnavailable", signIn: true }],
  ] as const)("is the end of the attempt: %s", (_, end, expected) => {
    const bridge = scriptedBridge();
    return withBridges("steps-ends", { relay: bridge }, ({ begins, reaches, accounts }) =>
      Effect.gen(function* () {
        const { attempt, run } = yield* begins(bridge, { integration: "relay" });
        run.offers(codeStep("c-1"));
        yield* reaches(attempt, (seen) => wordOf(seen) === "step");
        run.ends(end);
        expect({ seen: yield* reaches(attempt, (seen) => wordOf(seen) !== "step"), accounts: yield* accounts }).toEqual({ seen: expect.objectContaining(expected), accounts: [] });
      }),
    );
  });

  test.each([
    ["an address outside its places", codeStep("c-1", undefined, "https://elsewhere.example/link")],
    ["a page outside its places", pageStep("https://elsewhere.example/login")],
    ["a step of OAuth", { _tag: "OAuth", place: pinStep().place, address: "https://school.example/oauth" } as const],
  ] as const)("is SessionUnavailable after %s, and no window opens", (_, offered) => {
    const opened: Array<string> = [];
    const opens = () => Effect.sync(() => (opened.push("window"), { outcome: Effect.never }));
    const bridge = scriptedBridge({ handlers: { Browser: opens } });
    return withBridges("steps-places", { relay: bridge }, ({ begins, word }) =>
      Effect.gen(function* () {
        const { attempt, run } = yield* begins(bridge, { integration: "relay" });
        run.offers(offered);
        expect({ seen: yield* word(attempt, "SessionUnavailable"), opened }).toEqual({ seen: { _tag: "SessionUnavailable", signIn: true }, opened: [] });
      }),
    );
  });

  test.each([
    ["with a time", 90, 90, "provider"],
    ["without a time", undefined, 60, "core"],
    ["of one day for a time of a year", 31_536_000, 86_400, "provider"],
  ] as const)("is a pause %s, also for the next start, and a start at its end opens a new attempt", (_, seconds, pause, untilOrigin) => {
    const bridge = scriptedBridge();
    return withBridges("steps-limited", { relay: bridge }, ({ begins, connects, step, word }) =>
      Effect.gen(function* () {
        const { attempt, run } = yield* begins(bridge, { integration: "relay" });
        run.offers(codeStep("c-1"));
        yield* step(attempt);
        run.ends({ _tag: "Unproven", reason: "RateLimited", ...(seconds === undefined ? {} : { retryAfter: Duration.seconds(seconds) }) });
        const ended = yield* word(attempt, "Cooldown");
        const lasts = pause * 1_000;
        yield* TestClock.adjust(lasts - 1);
        const before = yield* Effect.flip(connects.start({ integration: "relay" }));
        const runs = bridge.runs.length;
        yield* TestClock.adjust(1);
        const again = yield* begins(bridge, { integration: "relay" });
        const cooldown = { _tag: "Cooldown" as const, until: DateTime.makeUnsafe(began + lasts), untilOrigin };
        expect({ ended, before, runs, again: again.attempt !== attempt }).toEqual({ ended: cooldown, before: cooldown, runs: 1, again: true });
      }),
    );
  });
});

describe("a page at the site that the person gave", () => {
  test("is a step, and a page beside it ends the attempt", () => {
    const bridge = scriptedBridge({ places: { pages: ["site"], schemes: ["schoolapp"] } });
    return withBridges("steps-site", { relay: bridge }, ({ begins, step, word }) =>
      Effect.gen(function* () {
        const { attempt, run } = yield* begins(bridge, { integration: "relay", site: "https://school.example/moodle" });
        run.offers(pageStep("https://school.example/moodle/login"));
        yield* step(attempt);
        run.offers(pageStep("https://school.example/other"));
        expect(yield* word(attempt, "SessionUnavailable")).toEqual({ _tag: "SessionUnavailable", signIn: true });
      }),
    );
  });
});

describe("a computer without Chrome", () => {
  test("opens the first step of a bridge for the person, and a site with a window still asks for Chrome", () => {
    const bridge = scriptedBridge();
    return withBridges("steps-chrome", { relay: bridge }, ({ begins, connects, step }) =>
      Effect.gen(function* () {
        const { attempt, run } = yield* begins(bridge, { integration: "relay" });
        run.offers(codeStep("c-1"));
        yield* step(attempt);
        expect(yield* Effect.flip(connects.start({ integration }))).toEqual({ _tag: "BrowserMissing", reason: "absent" });
      }),
    );
  });
});

test("the code, the link, the address and the value stay with the person", () => {
  const secrets = ["canary-code", "canary-link", "canary-passport", "canary-pin"];
  const bridge = scriptedBridge();
  return withBridges("steps-canaries", { relay: bridge }, ({ begins, connects, step, answer, code, follow, logs }) =>
    Effect.gen(function* () {
      const seen: Array<unknown> = [];
      let page: Seen | undefined;
      const { attempt, run } = yield* begins(bridge, { integration: "relay" });
      let known: string | undefined;
      const shown: Array<unknown> = [];
      for (const offered of [codeStep("canary-code", 60, "https://school.example/canary-link"), pageStep("https://school.example/login?passport=canary-passport"), pinStep()]) {
        run.offers(offered);
        known = yield* step(attempt, known);
        const state = yield* follow(attempt);
        if (stepOf(state)?.kind === "browser") page = state;
        seen.push(state, yield* connects.running);
        shown.push(yield* code(attempt, known));
      }
      seen.push(yield* answer(attempt, known ?? "", { code: "canary-pin" }));
      const answering = yield* Effect.forkChild(answer(attempt, known ?? "", { pin: "canary-pin" }));
      yield* until(Effect.sync(() => run.answers.length > 0));
      seen.push(yield* follow(attempt));
      run.ends({ _tag: "Unproven", reason: "Unknown" });
      seen.push(yield* Fiber.join(answering), yield* answer(attempt, known ?? "", { pin: "canary-pin" }), yield* follow(attempt));
      const text = `${JSON.stringify(seen)}${Bun.inspect(seen, { depth: 20 })}${logs.join("\n")}`;
      expect({ leaked: secrets.filter((secret) => text.includes(secret)), shown: shown[0], host: page === undefined ? undefined : stepOf(page) }).toEqual({
        leaked: [],
        shown: { code: { qr: "canary-code" }, open: "https://school.example/canary-link" },
        host: expect.objectContaining({ host: "school.example", app: "schoolapp" }),
      });
      expect(logs.length).toBeGreaterThan(0);
    }),
  );
});

test.each(["begin", "next"] as const)("a bridge that breaks leaves no word of it: %s", (where) => {
  const breaks = Effect.die(Object.assign(new Error("canary-message"), { reason: "canary-reason" }));
  const bridge = scriptedBridge({ instead: where === "begin" ? { begin: breaks } : { next: () => breaks } });
  return withBridges("steps-defect", { relay: bridge }, ({ start, word, logs }) =>
    Effect.gen(function* () {
      const ended = yield* word(yield* start({ integration: "relay" }), "OutcomeUnknown");
      yield* until(Effect.sync(() => logs.length > 0));
      expect(`${Bun.inspect(ended)}${logs.join("\n")}`).not.toContain("canary");
    }),
  );
});

test("the engine keeps no value while the bridge checks it", () => {
  let heard = false;
  const bridge = scriptedBridge({ instead: { answer: () => Effect.sync(() => void (heard = true)) } });
  return withBridges("steps-memory", { relay: bridge }, ({ begins, step, person }) =>
    Effect.gen(function* () {
      const { attempt, run } = yield* begins(bridge, { integration: "relay" });
      run.offers(pinStep());
      const id = yield* step(attempt);
      const sent = () => {
        const pin = Redacted.make("canary-pin");
        return { kept: new WeakRef(pin), work: person.answer(attempt, id, { pin }) };
      };
      const { kept, answering } = yield* Effect.suspend(() => {
        const { kept, work } = sent();
        return Effect.map(Effect.forkChild(work), (answering) => ({ kept, answering }));
      });
      yield* until(Effect.sync(() => heard));
      yield* until(Effect.sync(() => (Bun.gc(true), kept.deref() === undefined)));
      expect(answering.pollUnsafe()).toBeUndefined();
    }),
  );
});
