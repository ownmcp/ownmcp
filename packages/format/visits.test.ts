import { describe, expect, test } from "bun:test";
import { Effect, Fiber, Result } from "effect";
import { TestClock } from "effect/testing";
import { type Loss, seenIn, type Visited, visitPages } from "./visits.ts";

type Failure = "no answer" | "no tab" | "signed out";
type Step = { readonly takes: number; readonly gives: Visited | Failure };

const begun = 1_000_000;
const page = (text: string): Visited => ({ read: { landing: "/", fields: {}, regions: { main: { text, links: [] } }, entries: 0 } });
const lossOf = (failure: Failure): Loss => (failure === "no answer" ? "page" : failure === "no tab" ? "call" : undefined);

const walked = (steps: { readonly [name: string]: Step }, stored: ReadonlyMap<string, { readonly read: Extract<Visited, { readonly read: unknown }>["read"]; readonly readAt: number }> = new Map()) => {
  const asked: Array<string> = [];
  const visit = (name: string) =>
    Effect.suspend(() => {
      asked.push(name);
      const { takes, gives } = steps[name] ?? { takes: 0, gives: "signed out" };
      return Effect.andThen(Effect.sleep(takes), typeof gives === "string" ? Effect.fail(gives) : Effect.succeed(gives));
    });
  return Effect.runPromise(
    Effect.gen(function* () {
      yield* TestClock.setTime(begun);
      const walk = yield* Effect.forkChild(Effect.result(visitPages(Object.keys(steps), begun, lossOf, visit)));
      yield* TestClock.adjust(120_000);
      const visits = yield* Fiber.join(walk);
      const seen = Result.flatMap(visits, (found) => seenIn(found, stored, begun + 60_500));
      return { asked, seen: Result.match(seen, { onFailure: (failure) => failure, onSuccess: (pages) => Object.fromEntries([...pages].map(([name, found]) => [name, "read" in found ? found.ageSeconds : found.notRead])) }) };
    }).pipe(Effect.provide(TestClock.layer())),
  );
};

describe("the walk over the pages of a call", () => {
  test("starts a page up to 45 s after the start, and the rest says time", async () => {
    const [slow, quick] = [{ takes: 22_500, gives: page("slow") }, { takes: 1, gives: page("quick") }];
    expect(await walked({ a: slow, b: slow, c: quick, d: quick })).toEqual({ asked: ["a", "b", "c"], seen: { a: 60, b: 38, c: 15, d: "time" } });
  });

  test("cuts a page off 55 s after the start and keeps the earlier ones", async () => {
    expect(await walked({ a: { takes: 39_000, gives: page("a") }, b: { takes: 50_000, gives: page("b") }, c: { takes: 0, gives: page("c") } })).toEqual({ asked: ["a", "b"], seen: { a: 60, b: "time", c: "time" } });
  });

  test("keeps the text of a page that is read up to the limit of its reader and takes 1.9 s to hand it over", async () => {
    const until = (notAfter: number) => Effect.andThen(Effect.sleep(notAfter + 1_900 - begun - 44_000), Effect.succeed(page("late")));
    const seen = await Effect.runPromise(
      Effect.gen(function* () {
        yield* TestClock.setTime(begun + 44_000);
        const walk = yield* Effect.forkChild(visitPages(["late"], begun, lossOf, (_page, notAfter) => until(notAfter)));
        yield* TestClock.adjust(60_000);
        return yield* Fiber.join(walk);
      }).pipe(Effect.provide(TestClock.layer())),
    );
    expect([[...seen.loaded.keys()], [...seen.notRead]]).toEqual([["late"], []]);
  });

  test("goes on after a page without an answer, and stops after the tab is gone", async () => {
    const [read, lost, gone] = [{ takes: 0, gives: page("read") }, { takes: 0, gives: "no answer" }, { takes: 0, gives: "no tab" }] as const;
    expect([await walked({ a: lost, b: read }), await walked({ a: read, b: gone, c: read })]).toEqual([
      { asked: ["a", "b"], seen: { a: "time", b: 60 } },
      { asked: ["a", "b"], seen: { a: 60, b: "time", c: "time" } },
    ]);
  });

  test("fails with its first loss if no page and no stored page answers", async () => {
    const lost = { takes: 0, gives: "no answer" } as const;
    const stored = new Map([["z", { read: { landing: "/", fields: {}, regions: {}, entries: 0 }, readAt: begun - 3_600_000 }]]);
    expect([(await walked({ a: lost, b: { takes: 0, gives: "no tab" } })).seen, (await walked({ a: lost }, stored)).seen, (await walked({ a: lost, b: { takes: 0, gives: { notRead: "not_on_page" } } })).seen]).toEqual(["no answer", { a: "time", z: 3_660 }, { a: "time", b: "not_on_page" }]);
  });

  test("ends at once if the person is signed out, whatever it read before", async () => {
    expect(await walked({ a: { takes: 0, gives: page("a") }, b: { takes: 0, gives: "signed out" }, c: { takes: 0, gives: page("c") } })).toEqual({ asked: ["a", "b"], seen: "signed out" });
  });
});
