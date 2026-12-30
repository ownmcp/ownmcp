import { describe, expect, test } from "bun:test";
import { SiteAnswer } from "@ownmcp.dev/bridge-sdk";
import { Effect, Fiber, Result } from "effect";
import { TestClock } from "effect/testing";
import { findSite } from "./site-check.ts";
import { sitesOf } from "./site-folders.ts";

const { Found, Moved, OtherSoftware } = SiteAnswer.cases;

const school = "https://learn.norvale.example";
const pasted = `${school}/moodle/course/view.php?id=1&token=x`;
const found = Found.make({ address: `${school}/moodle`, name: "Norvale" });

type Asked = Effect.Effect<SiteAnswer, "refused">;

const search = (answers: Readonly<Record<string, Asked>>, use: (asking: Fiber.Fiber<SiteAnswer, unknown>) => Effect.Effect<unknown> = () => Effect.void) => {
  const asked: Array<string> = [];
  const stopped: Array<string> = [];
  const ask = (site: string) =>
    Effect.suspend(() => {
      asked.push(site);
      return Effect.onInterrupt(answers[site] ?? Effect.succeed(OtherSoftware.make({})), () => Effect.sync(() => stopped.push(site)));
    });
  return Effect.runPromise(
    Effect.gen(function* () {
      const asking = yield* Effect.forkChild(Effect.result(findSite(sitesOf(pasted), ask)));
      yield* TestClock.adjust(0);
      yield* use(asking);
      const exit = asking.pollUnsafe();
      const end = exit === undefined ? "open" : exit._tag === "Failure" ? "stopped" : Result.match(exit.value, { onFailure: (error) => (error === "refused" ? error : error._tag), onSuccess: (answer) => answer });
      return { asked, stopped: [...stopped], end };
    }).pipe(Effect.provide(TestClock.layer())),
  );
};

describe("the search for the site of a pasted address", () => {
  test("ends at the first folder that is a site, and asks each folder without the page and its query", async () => {
    expect(await search({ [`${school}/moodle`]: Effect.succeed(found) })).toEqual({ asked: [`${school}/moodle/course`, `${school}/moodle`], stopped: [], end: found });
  });

  test("asks three folders at most, and says that other software runs there", async () => {
    expect(await search({})).toEqual({ asked: [`${school}/moodle/course`, `${school}/moodle`, school], stopped: [], end: OtherSoftware.make({}) });
  });

  for (const [what, answer] of [
    ["that moved", Moved.make({ address: "https://new.norvale.example" })],
    ["that names another address for itself", Found.make({ address: "https://new.norvale.example", name: "Norvale" })],
  ] as const) {
    test(`hands the new address of a site ${what} to the person and asks nothing there`, async () => {
      expect(await search({ [`${school}/moodle/course`]: Effect.succeed(answer) })).toEqual({ asked: [`${school}/moodle/course`], stopped: [], end: Moved.make({ address: "https://new.norvale.example" }) });
    });
  }

  test("ends at the first failure, since all folders lie on one host", async () => {
    expect(await search({ [`${school}/moodle/course`]: Effect.fail("refused") })).toEqual({ asked: [`${school}/moodle/course`], stopped: [], end: "refused" });
  });

  const slow = { [`${school}/moodle/course`]: Effect.delay(Effect.succeed(OtherSoftware.make({})), "10 seconds"), [`${school}/moodle`]: Effect.never };

  test("stays open for 15 seconds over all folders together, and then stops the question that runs", async () => {
    const asked = [`${school}/moodle/course`, `${school}/moodle`];
    expect(await search(slow, () => TestClock.adjust(14_999))).toEqual({ asked, stopped: [], end: "open" });
    expect(await search(slow, () => TestClock.adjust(15_000))).toEqual({ asked, stopped: [`${school}/moodle`], end: "SiteSilent" });
  });

  test("stops its question when the person types on", async () => {
    expect(await search(slow, (asking) => Fiber.interrupt(asking))).toEqual({ asked: [`${school}/moodle/course`], stopped: [`${school}/moodle/course`], end: "stopped" });
  });
});
