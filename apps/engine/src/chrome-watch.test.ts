import { describe, expect, test } from "bun:test";
import { NoAnswer, PipeEnded } from "@ownmcp/browser/errors";
import type { Generation } from "@ownmcp/browser/supervisor";
import { Duration, Effect, Fiber, Logger, PubSub } from "effect";
import { TestClock } from "effect/testing";
import { askEvery, chromeWatch } from "./chrome-watch.ts";

type Question = "network" | "page";

type Answers = { readonly [question in Question]: Effect.Effect<void> };

const settled = Effect.replicateEffect(Effect.yieldNow, 20, { discard: true });

const passes = (seconds: number) => Effect.andThen(settled, Effect.andThen(TestClock.adjust(Duration.seconds(seconds)), settled));

const watched = async <A>(answers: Answers, use: (world: { readonly watch: ReturnType<typeof chromeWatch>; readonly ends: Array<Question>; readonly asked: Array<unknown> }) => Effect.Effect<A>) => {
  const ends: Array<Question> = [];
  const asked: Array<unknown> = [];
  const lines: Array<unknown> = [];
  const value = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const events = yield* PubSub.unbounded<never>();
        const chrome: Generation = {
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
          ended: Effect.never,
          stopped: Effect.never,
          events: PubSub.subscribe(events),
        };
        const end = (question: Question) => Effect.sync(() => void ends.push(question));
        const watch = chromeWatch(chrome, { scope: yield* Effect.scope, every: askEvery, ends: { network: end("network"), page: end("page") } });
        return yield* use({ watch, ends, asked });
      }),
    ).pipe(Effect.provide([TestClock.layer(), Logger.layer([Logger.make(({ message }) => void lines.push(...[message].flat()))])])),
  );
  return { value, ends, asked, lines };
};

const silent = Effect.never;

const line = (place: string) => `a Chrome stands still: ${place} silent for 12 questions`;

describe("the watch of a Chrome that gave no answer", () => {
  test.each([
    ["no question", { network: silent, page: silent }, ["network"], [line("main or network process")]],
    ["the question of the page alone", { network: silent, page: Effect.void }, ["network"], [line("main or network process")]],
    ["the question of the network process alone", { network: Effect.void, page: silent }, ["page"], [line("page")]],
    ["both questions", { network: Effect.void, page: Effect.void }, [], []],
  ] as const)("ends it after 12 rounds by what stands still when it answers %s", async (_, answers, expected, logged) => {
    const observed = await watched(answers, ({ watch, ends }) =>
      Effect.gen(function* () {
        yield* watch.start("session");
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
    const observed = await watched({ network: late, page: late }, ({ watch }) => Effect.andThen(watch.start("session"), passes(300)));
    expect(observed.ends).toEqual([]);
  });

  test("runs once for two starts, and again for a start after its end", async () => {
    const observed = await watched({ network: silent, page: Effect.void }, ({ watch, ends }) =>
      Effect.gen(function* () {
        yield* watch.start("session");
        yield* passes(30);
        yield* watch.start("session");
        yield* passes(31);
        const once = [...ends];
        yield* passes(60);
        const alone = [...ends];
        yield* watch.start("session");
        yield* passes(61);
        return { once, alone };
      }),
    );
    expect({ ...observed.value, ends: observed.ends }).toEqual({ once: ["network"], alone: ["network"], ends: ["network", "network"] });
  });

  test("starts at a question of a call that gets no answer, and at a call that ends without a result after 45 seconds", async () => {
    const failing = (seconds: number) => Effect.andThen(Effect.sleep(Duration.seconds(seconds)), Effect.fail(new PipeEnded({ detail: "" })));
    const startedBy = async (call: (watch: ReturnType<typeof chromeWatch>) => Effect.Effect<unknown, unknown>) =>
      (await watched({ network: silent, page: silent }, ({ watch }) => Effect.andThen(Effect.forkChild(Effect.ignore(call(watch))), passes(200)))).ends.length;
    const starts = {
      unanswered: await startedBy((watch) => watch.heard("session").call("Browser.getVersion")),
      long: await startedBy((watch) => watch.called("session", failing(46))),
      cut: await startedBy((watch) => watch.called("session", Effect.timeoutOption(Effect.never, Duration.seconds(46)).pipe(Effect.andThen(Effect.interrupt)))),
      short: await startedBy((watch) => watch.called("session", failing(44))),
      answered: await startedBy((watch) => watch.called("session", Effect.sleep(Duration.seconds(50)))),
    };
    expect(starts).toEqual({ unanswered: 1, long: 1, cut: 1, short: 0, answered: 0 });
  });

  test("asks for the cookies of an address that no site can have, and of no other", async () => {
    const observed = await watched({ network: silent, page: silent }, ({ watch }) => Effect.andThen(watch.start("session"), passes(61)));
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
        yield* passes(2);
        return { known, ended: [...ends], returned: writing.pollUnsafe() !== undefined };
      }),
    );

  test("ends a Chrome that does not answer by its limit, before the write returns", async () => {
    const { value, asked, lines } = await cutAfterAMinute({ network: silent, page: silent });
    expect({ value, asked: asked.length, lines }).toEqual({ value: { known: false, ended: ["network"], returned: true }, asked: 1, lines: ["a Chrome stands still: main or network process silent at the limit of a write, 60000 ms"] });
  });

  test("leaves a Chrome alone that answers 14 seconds after the question", async () => {
    const { value } = await cutAfterAMinute({ network: Effect.sleep(Duration.seconds(14)), page: silent });
    expect(value).toEqual({ known: true, ended: [], returned: true });
  });

  test("leaves a Chrome alone when somebody stops the write before its limit", async () => {
    const { ends } = await watched({ network: silent, page: silent }, ({ watch }) =>
      Effect.gen(function* () {
        const writing = yield* Effect.forkChild(watch.written("session", { notAfter: 60_000 }, Effect.never));
        yield* passes(55);
        yield* Fiber.interrupt(writing);
        yield* passes(20);
      }),
    );
    expect(ends).toEqual([]);
  });
});
