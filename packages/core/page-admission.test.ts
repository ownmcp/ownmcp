import { describe, expect, test } from "bun:test";
import { Effect, Result } from "effect";
import { CoolingDown, LimitReached } from "./journal.ts";
import { admittedPages } from "./page-admission.ts";

const limit = (key: "class" | "route" | "day") => new LimitReached({ key, resetAt: 60_000, share: false });

const admittedWith = (room: number, key: "class" | "route" | "day", pages: ReadonlyArray<string>) => {
  const asked: Array<ReadonlyArray<string>> = [];
  const admit = (each: ReadonlyArray<string>) => {
    asked.push(each);
    return each.length > room ? Effect.fail(limit(key)) : Effect.succeed(each.join());
  };
  return Effect.runSync(Effect.map(admittedPages(pages, admit), ({ pages, notRead, admitted, refusal }) => ({ pages, notRead: [...notRead], admitted, refused: refusal?.key, tries: asked.length })));
};

describe("the pages that the limits leave to a call", () => {
  test("are all pages if there is room, in one reservation", () => {
    expect(admittedWith(3, "class", ["a", "b", "c"])).toEqual({ pages: ["a", "b", "c"], notRead: [], admitted: "a,b,c", refused: undefined, tries: 1 });
  });

  test.each([
    ["class", "daily_limit"],
    ["day", "daily_limit"],
    ["route", "minute_limit"],
  ] as const)("lose the last ones to the limit of the %s, and each says %s", (key, reason) => {
    expect(admittedWith(1, key, ["a", "b", "c"])).toEqual({ pages: ["a"], notRead: [["c", reason], ["b", reason]], admitted: "a", refused: undefined, tries: 3 });
  });

  test("are none without room, with the refusal of the first page", () => {
    expect(admittedWith(0, "route", ["a", "b"])).toEqual({ pages: [], notRead: [["b", "minute_limit"], ["a", "minute_limit"]], admitted: undefined, refused: "route", tries: 2 });
  });

  test("end the call at another refusal after one try", () => {
    let tries = 0;
    const cooling = Effect.suspend(() => {
      tries += 1;
      return Effect.fail(new CoolingDown({ until: 60_000, untilOrigin: "provider" }));
    });
    const ended = Effect.runSync(Effect.result(admittedPages(["a", "b"], () => cooling)));
    expect({ failure: Result.isFailure(ended) && ended.failure._tag, tries }).toEqual({ failure: "CoolingDown", tries: 1 });
  });
});
