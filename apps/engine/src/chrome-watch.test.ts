import { describe, expect, test } from "bun:test";
import { type BrowserFailure, NoAnswer, PipeEnded, Refused } from "@ownmcp.dev/browser/errors";
import type { Generation, Stopped } from "@ownmcp.dev/browser/supervisor";
import { Clock, Deferred, Duration, Effect, Exit, Fiber, Logger, PubSub, Scope } from "effect";
import { TestClock } from "effect/testing";
import { askEvery, type ChromeWatch, chromeWatch } from "./chrome-watch.ts";

type Question = "network" | "page";

type Answers = { readonly [question in Question]: Effect.Effect<void, Refused> };

const settled = Effect.replicateEffect(Effect.yieldNow, 20, { discard: true });

const passes = (seconds: number) => Effect.andThen(settled, Effect.andThen(TestClock.adjust(Duration.seconds(seconds)), settled));

type End = Partial<Pick<Generation, "ended" | "stopped">> & { readonly lasts?: Duration.Duration };

const watched = async <A>(
  answers: Answers,
  use: (world: { readonly watch: ChromeWatch; readonly ends: Array<Question>; readonly asked: Array<unknown>; readonly closes: Effect.Effect<void> }) => Effect.Effect<A>,
  { ended = Effect.never, stopped = Effect.never, lasts = Duration.zero }: End = {},
) => {
  const ends: Array<Question> = [];
  const asked: Array<unknown> = [];
  const lines: Array<unknown> = [];
  return await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const events = yield* PubSub.unbounded<never>();
        const chrome: Generation = {
          connection: {},
          pid: 1,
          directory: "generation",
          crashDumps: "crash-dumps",
          version: { product: "Chrome/159", revision: "1", protocolVersion: "1.3" },
          call: (method, params, _, within = Duration.seconds(15)) =>
            Effect.suspend(() => {
              if (method === "Browser.getVersion") return Effect.fail(new NoAnswer({ method }));
              asked.push(params);
              return Effect.timeoutOrElse(Effect.as(answers[method === "Network.getCookies" ? "network" : "page"], {}), { duration: within, orElse: () => Effect.fail(new NoAnswer({ method })) });
            }),
          ended,
          stopped,
          events: PubSub.subscribe(events),
        };
        const end = (question: Question) => Effect.andThen(Effect.sleep(lasts), Effect.sync(() => void ends.push(question)));
        const scope = yield* Scope.fork(yield* Effect.scope, "sequential");
        const watch = chromeWatch(chrome, { scope, every: askEvery, ends: { network: end("network"), page: end("page") } });
        const value = yield* use({ watch, ends, asked, closes: Scope.close(scope, Exit.void) });
        const observed = { value, ends: [...ends], asked: [...asked], lines: [...lines] };
        yield* passes(120);
        return observed;
      }),
    ).pipe(Effect.provide([TestClock.layer(), Logger.layer([Logger.make(({ message }) => void lines.push(...[message].flat()))])])),
  );
};

const unanswered = (watch: ChromeWatch) => Effect.ignore(watch.heard("session").call("Browser.getVersion"));

const silent = Effect.never;

const refused = Effect.fail(new Refused({ method: "", detail: "" }));

const line = (place: string) => `a Chrome stands still: ${place} silent for 12 questions`;

describe("the watch of a Chrome that gave no answer", () => {
  test.each([
    ["no question", { network: silent, page: silent }, ["network"], [line("main or network process")]],
    ["the question of the page alone", { network: silent, page: Effect.void }, ["network"], [line("main or network process")]],
    ["the question of the network process alone", { network: Effect.void, page: silent }, ["page"], [line("page")]],
    ["both questions", { network: Effect.void, page: Effect.void }, [], []],
    ["both questions with a refusal", { network: refused, page: refused }, [], []],
  ] as const)("ends it after 12 rounds by what stands still when it answers %s", async (_, answers, expected, logged) => {
    const observed = await watched(answers, ({ watch, ends }) =>
      Effect.gen(function* () {
        yield* unanswered(watch);
        yield* passes(59);
        const early = [...ends];
        yield* passes(2);
        return early;
      }),
    );
    expect({ early: observed.value, ends: observed.ends, lines: observed.lines }).toEqual({ early: [], ends: [...expected], lines: [...logged] });
  });

  test("counts an answer that comes 22 seconds after its question", async () => {
    const late = Effect.sleep(Duration.seconds(22));
    const observed = await watched({ network: late, page: late }, ({ watch }) => Effect.andThen(unanswered(watch), passes(300)));
    expect(observed.ends).toEqual([]);
  });

  test("runs once for two questions without an answer, and again for one after its end", async () => {
    const observed = await watched({ network: silent, page: Effect.void }, ({ watch, ends }) =>
      Effect.gen(function* () {
        yield* unanswered(watch);
        yield* passes(30);
        yield* unanswered(watch);
        yield* passes(31);
        const once = [...ends];
        yield* passes(60);
        const alone = [...ends];
        yield* unanswered(watch);
        yield* passes(61);
        return { once, alone };
      }),
    );
    expect({ ...observed.value, ends: observed.ends }).toEqual({ once: ["network"], alone: ["network"], ends: ["network", "network"] });
  });

  test("starts at a question of a call that gets no answer, and at a call that somebody stops or that ends without a result after 45 seconds", async () => {
    const failing = (seconds: number) => Effect.andThen(Effect.sleep(Duration.seconds(seconds)), Effect.fail(new PipeEnded({ detail: "" })));
    const startedBy = async (call: (watch: ChromeWatch) => Effect.Effect<unknown, unknown>) =>
      (await watched({ network: silent, page: silent }, ({ watch }) => Effect.andThen(Effect.forkChild(Effect.ignore(call(watch))), passes(200)))).ends.length;
    const starts = {
      unanswered: await startedBy(unanswered),
      long: await startedBy((watch) => watch.called("session", failing(46))),
      cut: await startedBy((watch) => watch.called("session", Effect.andThen(Effect.sleep(Duration.seconds(1)), Effect.interrupt))),
      short: await startedBy((watch) => watch.called("session", failing(44))),
      answered: await startedBy((watch) => watch.called("session", Effect.sleep(Duration.seconds(50)))),
    };
    expect(starts).toEqual({ unanswered: 1, long: 1, cut: 1, short: 0, answered: 0 });
  });

  test("ends a Chrome whose network process stands still although somebody stops each call after 30 seconds", async () => {
    const observed = await watched({ network: silent, page: Effect.void }, ({ watch, ends }) =>
      Effect.gen(function* () {
        const stopped = Effect.gen(function* () {
          const calling = yield* Effect.forkChild(watch.called("session", Effect.never));
          yield* passes(30);
          yield* Fiber.interrupt(calling);
        });
        yield* Effect.andThen(stopped, stopped);
        yield* passes(29);
        const early = [...ends];
        yield* passes(2);
        return early;
      }),
    );
    expect({ early: observed.value, ends: observed.ends }).toEqual({ early: [], ends: ["network"] });
  });

  test("asks for the cookies of an address that no site can have, and of no other", async () => {
    const observed = await watched({ network: silent, page: silent }, ({ watch }) => Effect.andThen(unanswered(watch), passes(61)));
    const addresses = observed.asked.flatMap((params) => (typeof params === "object" && params !== null && "urls" in params ? [params.urls] : []));
    expect(new Set(addresses.map((urls) => JSON.stringify(urls)))).toEqual(new Set(['["https://ownmcp.invalid/"]']));
  });
});

describe("a write that gets no answer", () => {
  const cutAfterAMinute = (answers: Answers) =>
    watched(answers, ({ watch, ends }) =>
      Effect.gen(function* () {
        const writing = yield* Effect.forkChild(Effect.timeoutOption(watch.written("session", { notAfter: 60_000 }, Effect.never), Duration.millis(60_001)));
        yield* passes(44);
        yield* passes(17);
        const known = writing.pollUnsafe() !== undefined;
        yield* passes(1);
        const early = !known && writing.pollUnsafe() !== undefined;
        yield* passes(2);
        return { known, early, ended: [...ends], returned: writing.pollUnsafe() !== undefined };
      }),
      { lasts: Duration.seconds(2) },
    );

  test("ends a Chrome that does not answer by its limit, before the write returns", async () => {
    const { value, asked, lines } = await cutAfterAMinute({ network: silent, page: silent });
    expect({ value, asked: asked.length, lines }).toEqual({ value: { known: false, early: false, ended: ["network"], returned: true }, asked: 1, lines: ["a Chrome stands still: main or network process silent at the end of a write"] });
  });

  test("leaves a Chrome alone that answers 14 seconds after the question", async () => {
    const { value } = await cutAfterAMinute({ network: Effect.sleep(Duration.seconds(14)), page: silent });
    expect(value).toEqual({ known: true, early: false, ended: [], returned: true });
  });

  test.each([
    ["before the question, leaves Chrome alone", 44, silent, []],
    ["after a question without an answer, ends Chrome first", 55, silent, ["network"]],
    ["after the answer, leaves Chrome alone", 55, Effect.void, []],
    ["one second after the question, waits for a slow answer", 46, Effect.sleep(Duration.seconds(4)), []],
  ] as const)("that somebody stops %s", async (_, seconds, network, expected) => {
    const { value } = await watched({ network, page: silent }, ({ watch, ends }) =>
      Effect.gen(function* () {
        const writing = yield* Effect.forkChild(watch.written("session", { notAfter: 60_000 }, Effect.never));
        yield* passes(44);
        yield* passes(seconds - 44);
        const stopping = yield* Effect.forkChild(Fiber.interrupt(writing));
        yield* passes(5);
        return { ends: [...ends], stopped: stopping.pollUnsafe() !== undefined };
      }),
    );
    expect(value).toEqual({ ends: [...expected], stopped: true });
  });

  test("returns 20 seconds after the end of a silent Chrome began, although its processes do not go away", async () => {
    const { value } = await watched(
      { network: silent, page: silent },
      ({ watch }) =>
        Effect.gen(function* () {
          const failing = Effect.andThen(Effect.sleep(Duration.seconds(50)), Effect.fail(new PipeEnded({ detail: "" })));
          const writing = yield* Effect.forkChild(Effect.ignore(watch.written("session", { notAfter: 60_000 }, failing)));
          yield* passes(51);
          yield* passes(19);
          const early = writing.pollUnsafe() !== undefined;
          yield* passes(2);
          return { early, returned: writing.pollUnsafe() !== undefined };
        }),
      { lasts: Duration.seconds(30) },
    );
    expect(value).toEqual({ early: false, returned: true });
  });

  describe("in a Chrome that ends", () => {
    const pipeEnded = new PipeEnded({ detail: "" });

    const stoppedChrome: Stopped = { step: 1, leaderMs: 0, zeroMs: 0, helpersKilled: false, resolved: true };

    type Way = { readonly at: number; readonly network: Effect.Effect<void>; readonly end: "pipe" | "scope" | "pipe, one second after the write"; readonly by: "failure" | "person" };

    const returnedAfter = async ({ at, network, end, by }: Way, lasts: number, seconds: ReadonlyArray<number>) => {
      const ended = Deferred.makeUnsafe<BrowserFailure>();
      const stopped = Deferred.makeUnsafe<Stopped>();
      const failed = Deferred.makeUnsafe<never, PipeEnded>();
      const { value, ends, lines } = await watched(
        { network, page: silent },
        ({ watch, closes }) =>
          Effect.gen(function* () {
            const writing = yield* Effect.forkChild(Effect.exit(watch.written("session", { notAfter: 60_000 }, Deferred.await(failed))));
            yield* passes(at);
            if (end === "pipe") yield* Deferred.succeed(ended, pipeEnded);
            if (end === "scope") yield* closes;
            yield* by === "failure" ? Deferred.fail(failed, pipeEnded) : Effect.forkChild(Fiber.interrupt(writing));
            if (end === "pipe, one second after the write") {
              yield* passes(1);
              yield* Deferred.succeed(ended, pipeEnded);
            }
            yield* Effect.forkChild(Effect.andThen(Effect.sleep(Duration.seconds(lasts)), Deferred.succeed(stopped, stoppedChrome)));
            const returned: Array<boolean> = [];
            for (const more of seconds) {
              yield* passes(more);
              returned.push(writing.pollUnsafe() !== undefined);
            }
            return returned;
          }),
        { ended: Deferred.await(ended), stopped: Deferred.await(stopped) },
      );
      return { returned: value, ends, lines };
    };

    const cases = [
      ["and fails before the question", { at: 10, network: silent, end: "pipe", by: "failure" }],
      ["and fails after the answer to its question", { at: 50, network: Effect.void, end: "pipe", by: "failure" }],
      ["and fails while its question is open", { at: 47, network: silent, end: "pipe", by: "failure" }],
      ["just after the write failed, while its question is open", { at: 46, network: silent, end: "pipe, one second after the write", by: "failure" }],
      ["and is cancelled before the question", { at: 10, network: silent, end: "pipe", by: "person" }],
      ["and is cancelled after the answer to its question", { at: 50, network: Effect.void, end: "pipe", by: "person" }],
      ["and is cancelled while the pipe of that Chrome is still open", { at: 10, network: silent, end: "scope", by: "person" }],
    ] as const satisfies ReadonlyArray<readonly [string, Way]>;

    test.each(cases)("%s, returns once no process of it is left, and calls it not silent", async (_, way) => {
      expect(await returnedAfter(way, 3, [2, 2])).toEqual({ returned: [false, true], ends: [], lines: [] });
    });

    test("and whose processes do not go away returns after 20 seconds", async () => {
      expect((await returnedAfter(cases[0][1], 30, [19, 2])).returned).toEqual([false, true]);
    });
  });

  test.each([
    ["leaves a Chrome alone that answers", Effect.sleep(Duration.seconds(4)), []],
    ["ends a Chrome that does not answer", silent, ["network"]],
  ] as const)("%s after a sleep of the computer", async (_, network, expected) => {
    const { value } = await watched({ network, page: silent }, ({ watch, ends }) =>
      Effect.gen(function* () {
        const clock = yield* Clock.Clock;
        let slept = 0;
        const millis = () => clock.currentTimeMillisUnsafe() + slept;
        const wall: Clock.Clock = { ...clock, currentTimeMillisUnsafe: millis, currentTimeMillis: Effect.sync(millis) };
        const failing = Effect.andThen(Effect.sleep(Duration.seconds(10)), Effect.fail(new PipeEnded({ detail: "" })));
        const writing = yield* Effect.forkChild(Effect.provideService(Effect.ignore(watch.written("session", { notAfter: 60_000 }, failing)), Clock.Clock, wall));
        yield* passes(5);
        slept = 120_000;
        yield* passes(5);
        yield* passes(5);
        return { ends: [...ends], returned: writing.pollUnsafe() !== undefined };
      }),
    );
    expect(value).toEqual({ ends: [...expected], returned: true });
  });
});
