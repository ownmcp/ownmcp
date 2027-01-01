import { describe, expect, test } from "bun:test";
import { FixtureSite } from "@ownmcp.dev/fixture-site";
import { Duration, Effect, Fiber, Option, Schema } from "effect";
import { waysToLeave } from "../../../fixtures/site/reading.ts";
import { attach, browserOf } from "../cdp.ts";
import type { Generation } from "../supervisor.ts";
import { data, printSamplesAtTheEnd, run, started, waitFor } from "./chrome.ts";
import { blank, isTrue, labelled, made, openTabs, prepared, readerAt, visitTo, whole } from "./page-support.ts";

printSamplesAtTheEnd();

describe("a page that leaves its site", () => {
  const pressed = `new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => { const { x, y, width, height } = document.querySelector("#go").getBoundingClientRect(); resolve([x + width / 2, y + height / 2]); })))`;

  const newTabs: ReadonlySet<string> = new Set(["tab", "tab-with-opener", "tab-of-form", "open", "open-without-opener", "open-empty"]);

  const Spot = Schema.Struct({ result: Schema.Struct({ value: Schema.Tuple([Schema.Number, Schema.Number]) }) });

  const click = (browser: Generation, targetId: string) =>
    Effect.gen(function* () {
      const session = yield* attach(browser, targetId);
      const {
        result: {
          value: [x, y],
        },
      } = yield* Effect.flatMap(browser.call("Runtime.evaluate", { expression: pressed, awaitPromise: true, returnByValue: true }, session.id), Schema.decodeUnknownEffect(Spot));
      for (const type of ["mousePressed", "mouseReleased"] as const) yield* session.send("Input.dispatchMouseEvent", { type, x, y, button: "left", clickCount: 1 });
    });

  const ready = (browser: Generation, targetId: string) =>
    Effect.gen(function* () {
      const session = yield* attach(browser, targetId);
      yield* waitFor("the control of the page", Effect.option(browser.call("Runtime.evaluate", { expression: `document.readyState === "complete" && document.querySelector("#go") !== null`, returnByValue: true }, session.id)), Option.exists(isTrue));
    });

  const opensNoTab = process.platform === "darwin";

  const unguarded = (browser: Generation, url: string, _origin: string, arrivals: Effect.Effect<ReadonlyArray<unknown>>) =>
    Effect.gen(function* () {
      const { targetInfos } = yield* browserOf(browser)("Target.getTargets", { filter: [{}] });
      const targetId = yield* blank(browser);
      for (const { targetId: before, type } of targetInfos) if (type === "page" || made.has(before)) yield* Effect.catchTag(browser.call("Target.closeTarget", { targetId: before }), "Refused", () => Effect.void);
      const session = yield* attach(browser, targetId);
      yield* prepared(browser)(session.id);
      yield* session.send("Page.navigate", { url, transitionType: "auto_toplevel" });
      yield* ready(browser, targetId);
      yield* click(browser, targetId);
      if (opensNoTab && newTabs.has(new URL(url).pathname.replace("/reading/leaving/", ""))) yield* Effect.sleep(Duration.seconds(2));
      else yield* waitFor("the document at the other origin", arrivals, (seen) => seen.length > 0, Duration.seconds(20));
      return "left";
    });

  const guarded = (browser: Generation, url: string, origin: string, _arrivals: Effect.Effect<ReadonlyArray<unknown>>) =>
    Effect.scoped(
      Effect.gen(function* () {
        const reader = yield* readerAt(browser, origin);
        const reading = yield* Effect.forkScoped(Effect.exit(reader.visit(visitTo(url, { ...whole, quiet: { forMs: 2_000, withinMs: 15_000 } }))));
        yield* ready(browser, reader.targetId);
        yield* click(browser, reader.targetId);
        return labelled(yield* Fiber.join(reading));
      }),
    );

  const left = (ways: ReadonlyArray<string>, to: "second" | "hops" | "own", by: typeof guarded) =>
    Effect.gen(function* () {
      const site = yield* FixtureSite;
      const browser = yield* started(yield* data);
      yield* browser.call("Browser.setDownloadBehavior", { behavior: "deny" });
      yield* blank(browser);
      const seen: Record<string, unknown> = {};
      const arrivals = Effect.map(site.arrivals, (all) => all.filter(({ path: at }) => at === "/reading/arrived" || at === "/reading/file"));
      for (const way of ways) {
        yield* site.clearArrivals;
        const outcome = yield* by(browser, `${site.origin}/reading/leaving/${way}?to=${to}`, site.origin, arrivals);
        const arrived = yield* arrivals;
        seen[way] = [outcome, arrived.map(({ at, destination }) => `${destination} at ${at}`), ...(by === guarded ? [yield* openTabs(browser)] : [])];
      }
      return seen;
    });

  const every = Object.keys(waysToLeave);

  const expected = (ways: ReadonlyArray<string>, of: (way: string) => unknown) => Object.fromEntries(ways.map((way) => [way, of(way)]));

  test.concurrent.each(["second", "hops"] as const)("sends no document to the other origin, and no tab stays: %s", async (to) => {
    expect(await run(left(every, to, guarded))).toEqual(expected(every, (way) => (way === "frame" ? ["read", ["iframe at second"], 1] : newTabs.has(way) ? ["read", [], 1] : ["OriginDenied", [], 1])));
  }, 120_000);

  test.concurrent("gets no second tab for a page of its own site either", async () => {
    expect(await run(left([...newTabs], "own", guarded))).toEqual(expected([...newTabs], () => ["read", [], 1]));
  }, 120_000);

  test.concurrent("reaches the other origin without the guard, in a new tab too where a hidden tab may open one", async () => {
    expect(await run(left(every, "second", unguarded))).toEqual(expected(every, (way) => ["left", opensNoTab && newTabs.has(way) ? [] : [`${way === "frame" ? "iframe" : "document"} at second`]]));
  }, 120_000);
});
