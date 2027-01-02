import { describe, expect, test } from "bun:test";
import { FixtureSite, type Hold } from "@ownmcp.dev/fixture-site";
import { Duration, Effect } from "effect";
import { data, opened, printSamplesAtTheEnd, runWith, started, waitFor } from "./chrome.ts";

printSamplesAtTheEnd();

const at = (path: string) =>
  Effect.gen(function* () {
    const site = yield* FixtureSite;
    const browser = yield* started(yield* data);
    const page = yield* opened(browser, site.origin);
    yield* page.evaluate(`location.href = ${JSON.stringify(path)}`);
    yield* page.until(`location.pathname === ${JSON.stringify(path)} && document.readyState === "complete"`);
    return { site, page };
  });

const reached = (hold: Hold) => Effect.orDie(Effect.timeout(hold.reached, Duration.seconds(15)));

describe.each([["open", {}], ["strict", { strict: true }]] as const)("an unsteady page of the %s site in Chrome", (_, options) => {
  const run = runWith(options);

  test("loses a button to an animation when the test says so, and gets it back at another place", async () => {
    const seen = await run(
      Effect.gen(function* () {
        const { site, page } = yield* at("/unsteady/button");
        const [leaves, returns] = [yield* site.stall("leaves"), yield* site.stall("returns")];
        const top = page.evaluate(`document.querySelector("#save").getBoundingClientRect().top`);
        const click = page.evaluate(`document.querySelector("#save").click()`);
        const saved = (times: number) => waitFor("the saves", site.count("saved"), ({ effects }) => effects === times);
        yield* page.evaluate(`window.isAnimated = false; new MutationObserver(([{ target }]) => { isAnimated ||= target.getAnimations().length > 0; }).observe(document.querySelector("#save"), { attributes: true }); 1`);
        const before = Number(yield* top);
        yield* click;
        yield* saved(1);
        yield* leaves.release;
        yield* reached(returns);
        const between = yield* page.evaluate(`[isAnimated, document.querySelector("#save") === null, [...document.querySelectorAll("button")].map((button) => button.textContent).join()].join(" ")`);
        yield* returns.release;
        yield* page.until(`document.querySelector("#save") !== null`);
        const moved = Number(yield* top) - before;
        yield* click;
        yield* saved(2);
        yield* site.stall("leaves").pipe(Effect.flatMap(({ reached: waits }) => Effect.andThen(page.evaluate("location.reload()"), waits)));
        yield* page.until(`document.readyState === "complete"`);
        return { between, isElsewhere: moved > 200, isBackAfterReload: Number(yield* top) === before };
      }),
    );
    expect(seen).toEqual({ between: "true true Share", isElsewhere: true, isBackAfterReload: true });
  });
});
