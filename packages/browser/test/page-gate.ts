import { describe, expect, test } from "bun:test";
import { FixtureSite } from "@ownmcp.dev/fixture-site";
import { Duration, Effect, Fiber, Option, Schema } from "effect";
import { waysToLeave } from "../../../fixtures/site/reading.ts";
import { attach } from "../cdp.ts";
import { gateOf } from "../page/gate.ts";
import { data, printSamplesAtTheEnd, run, started, waitFor } from "./chrome.ts";
import { blank, isTrue, labelled, made, openTabs, prepared, readerAt, visitTo, whole } from "./page-support.ts";

printSamplesAtTheEnd();

const Spot = Schema.Struct({ result: Schema.Struct({ value: Schema.Tuple([Schema.Number, Schema.Number]) }) });

const spot = `new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => { const { x, y, width, height } = document.querySelector("#go").getBoundingClientRect(); resolve([x + width / 2, y + height / 2]); })))`;

const every = Object.keys(waysToLeave);

const newTabs: ReadonlySet<string> = new Set(["tab", "tab-with-opener", "tab-of-form", "open", "open-without-opener", "open-empty"]);

const quietWhile = (forMs: number) => ({ ...whole, quiet: { forMs, withinMs: 40_000 } });

const leavingBy = (ways: ReadonlyArray<string>, { to, beside, frames }: { readonly to: "second" | "hops"; readonly beside: "after a page was read" | "while a page is read"; readonly frames: "every" | "own" }) =>
  Effect.gen(function* () {
    const site = yield* FixtureSite;
    const browser = yield* started(yield* data);
    yield* browser.call("Browser.setDownloadBehavior", { behavior: "deny" });
    const first = yield* blank(browser);
    const own = new Set([first]);
    const isSite = (address: string) => URL.parse(address)?.origin === site.origin;
    const gate = yield* gateOf(browser, { isOwn: (target) => Effect.sync(() => own.has(target) || made.has(target)), opens: isSite, shows: (address) => frames === "every" || isSite(address) });
    const target = yield* blank(browser);
    const session = yield* attach(browser, target);
    yield* session.send("Page.enable", {});
    yield* prepared(browser)(session.id);
    yield* gate.guards({ target, session: session.id });
    const reading = yield* Effect.forkScoped(Effect.scoped(Effect.exit(Effect.flatMap(readerAt({ ...browser }, site.origin), (reader) => reader.visit(visitTo(`${site.origin}/reading/people/tamsin-vale`, beside === "after a page was read" ? undefined : quietWhile(30_000)))))));
    if (beside === "after a page was read") expect(labelled(yield* Fiber.join(reading))).toBe("read");
    else yield* waitFor("the page of the read", Effect.map(site.arrivals, (all) => all.some(({ path }) => path.includes("/reading/people/"))), (arrived) => arrived);
    const tabs = yield* openTabs(browser);
    const seen: Record<string, { readonly arrived: ReadonlyArray<string>; readonly named: ReadonlyArray<string>; readonly tabs: number }> = {};
    for (const way of ways) {
      yield* session.send("Page.navigate", { url: `${site.origin}/reading/leaving/${way}?to=${to}`, transitionType: "auto_toplevel" });
      yield* waitFor("the control of the page", Effect.option(browser.call("Runtime.evaluate", { expression: `location.pathname.endsWith("/${way}") && document.readyState === "complete" && document.querySelector("#go") !== null`, returnByValue: true }, session.id)), Option.exists(isTrue));
      yield* site.clearArrivals;
      yield* gate.refused;
      const [x, y] = (yield* Effect.flatMap(browser.call("Runtime.evaluate", { expression: spot, awaitPromise: true, returnByValue: true }, session.id), Schema.decodeUnknownEffect(Spot))).result.value;
      for (const type of ["mousePressed", "mouseReleased"] as const) yield* session.send("Input.dispatchMouseEvent", { type, x, y, button: "left", clickCount: 1 });
      yield* Effect.sleep(Duration.millis(800));
      const arrived = (yield* site.arrivals).filter(({ path }) => path === "/reading/arrived" || path === "/reading/file").map(({ destination }) => String(destination));
      const named = (yield* gate.refused).map((address) => new URL(address).pathname);
      seen[way] = { arrived, named, tabs: (yield* openTabs(browser)) - tabs };
    }
    yield* Fiber.interrupt(reading);
    return seen;
  });

describe("the gate of a tab", () => {
  for (const beside of ["after a page was read", "while a page is read"] as const)
    for (const to of ["second", "hops"] as const)
      test(`lets no document leave for a closed origin ${beside}, and names its address: ${to}`, async () => {
        const landing = (way: string) => (way === "frame" ? [] : to === "hops" && newTabs.has(way) ? ["/reading/hops"] : [way === "download" ? "/reading/file" : "/reading/arrived"]);
        const seen = await run(leavingBy(every, { to, beside, frames: "own" }));
        const closedBeforeItAsked = seen["open-empty"]?.named.length === 0;
        expect(seen).toEqual(Object.fromEntries(every.map((way) => [way, { arrived: [], named: way === "open-empty" && closedBeforeItAsked ? [] : landing(way), tabs: 0 }])));
      }, 120_000);

  test("loads a frame of an origin that frames may show", async () => {
    expect(await run(leavingBy(["frame"], { to: "second", beside: "after a page was read", frames: "every" }))).toEqual({ frame: { arrived: ["iframe"], named: [], tabs: 0 } });
  }, 120_000);
});
