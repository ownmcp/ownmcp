import { describe, expect, test } from "bun:test";
import { NoAnswer, Refused } from "@ownmcp.dev/browser/errors";
import type { Event, Generation } from "@ownmcp.dev/browser/supervisor";
import { SessionUnavailable } from "@ownmcp.dev/core/executor";
import { compileRecipe } from "@ownmcp.dev/core/recipe";
import { Clock, Duration, Effect, Fiber, PubSub, Result } from "effect";
import { TestClock } from "effect/testing";
import { inPage, type PageOutcome } from "../../../packages/browser/page.ts";
import { besideTab, programless } from "../src/lease.ts";
import { signInArrivals } from "../src/sign-in-arrival.ts";
import { askedBeside } from "../src/sign-in-check.ts";
import { siteRecipeWith } from "./edited-recipe.ts";

const origin = "http://127.0.0.1:8787";

const recipe = siteRecipeWith({});

const proof = Result.getOrThrow(compileRecipe(recipe, { account: "a", device: "device-1", generation: 0, subject: undefined })).probes[origin];

type Behaviour = { readonly standsStill?: readonly [from: number, until: number]; readonly refusesTabs?: boolean; readonly refusesPrograms?: boolean; readonly loads?: boolean; readonly shows?: string; readonly probe?: "ann" | "nobody" | "limited" | "timeout" | "lost" };

const chromeThat = ({ standsStill: [from, until] = [0, 0], refusesTabs = false, refusesPrograms = true, loads = true, shows, probe = "ann" }: Behaviour) =>
  Effect.gen(function* () {
    const events = yield* PubSub.unbounded<Event>();
    const tabs = new Set<string>();
    const asking = new Set<string>();
    let [named, probes] = [0, 0];
    const outcomes: { readonly [P in "ann" | "nobody" | "limited" | "timeout"]: PageOutcome } = {
      ann: { kind: "reply", status: 200, headers: {}, body: JSON.stringify({ account: { id: "ann", name: "Ann" } }) },
      nobody: { kind: "reply", status: 401, headers: {}, body: "{}" },
      limited: { kind: "reply", status: 429, headers: { "retry-after": "600" }, body: "{}" },
      timeout: { kind: "timeout" },
    };
    const silent = (method: string, within: Duration.Duration) => Effect.andThen(Effect.sleep(within), new NoAnswer({ method }));
    const answer = (method: string, params: object, within: Duration.Duration): ReturnType<Generation["call"]> => {
      switch (method) {
        case "Target.createTarget": {
          if (refusesTabs) return Effect.fail(new Refused({ method, detail: "no hidden tabs" }));
          const targetId = `tab ${++named}`;
          tabs.add(targetId);
          return Effect.succeed({ targetId });
        }
        case "Target.closeTarget":
          return Effect.sync(() => ({ success: tabs.delete(String(Reflect.get(params, "targetId"))) }));
        case "Target.attachToTarget":
          return Effect.succeed({ sessionId: "s" });
        case "Target.getTargetInfo":
          return Effect.succeed({ targetInfo: { targetId: "t", type: "other" } });
        case "Page.getFrameTree":
          return Effect.succeed({ frameTree: { frame: { id: "f", loaderId: "l", ...(shows !== undefined ? { url: "chrome-error://chromewebdata/", unreachableUrl: `${origin}/` } : { url: `${origin}/` }) } } });
        case "Page.createIsolatedWorld":
          return Effect.succeed({ executionContextId: 1 });
        case "Runtime.evaluate": {
          const expression = String(Reflect.get(params, "expression"));
          if (expression.includes(programless)) {
            asking.add([...tabs].at(-1) ?? "");
            if (!refusesPrograms) return Effect.succeed({ result: {} });
            return Effect.as(PubSub.publish(events, { method: "Log.entryAdded", params: { entry: { text: `Not allowed to launch '${programless}'` } }, sessionId: "s" }), { result: {} });
          }
          if (expression.startsWith("document.readyState")) return Effect.succeed({ result: { value: shows ?? loads } });
          if (expression.startsWith("[screen.width")) return Effect.succeed({ result: { value: [1920, 1080] } });
          if (!expression.includes(inPage.toString())) return Effect.succeed({ result: { value: true } });
          probes += 1;
          if (probe === "lost") return silent(method, within);
          return Effect.as(Effect.sleep(probe === "timeout" ? Duration.millis(Duration.toMillis(within) - 5_000) : Duration.zero), { result: { value: outcomes[probe] } });
        }
        default:
          return Effect.succeed({});
      }
    };
    const generation: Generation = {
      connection: {},
      pid: 1,
      directory: "double",
      crashDumps: "double",
      version: { product: "Chrome/0", revision: "0", protocolVersion: "1.3" },
      ended: Effect.never,
      stopped: Effect.never,
      events: PubSub.subscribe(events),
      call: (method, params = {}, _, within = Duration.seconds(15)) =>
        Effect.flatMap(Clock.currentTimeMillis, (now) => {
          const wait = now < from * 1_000 ? 0 : Math.max(0, until * 1_000 - now);
          const later = Effect.andThen(wait === 0 ? Effect.void : Effect.sleep(Duration.millis(wait)), Effect.suspend(() => answer(method, params, within)));
          if (wait <= Duration.toMillis(within)) return later;
          return Effect.andThen(Number.isFinite(wait) ? Effect.forkDetach(Effect.ignore(later)) : Effect.void, silent(method, within));
        }),
    };
    return { generation, tabs, counts: () => ({ opens: named - asking.size, probes }) };
  });

const watched = (behaviour: Behaviour, addresses: ReadonlyArray<string> = ["/home"]) =>
  Effect.runPromise(
    Effect.gen(function* () {
      if (proof === undefined) return yield* Effect.die(new Error("The recipe declares no probe."));
      const { generation, tabs, counts } = yield* chromeThat(behaviour);
      const tab = yield* besideTab(generation, origin, new SessionUnavailable({ account: "a" }));
      const { shows, verdict } = signInArrivals(recipe.document, origin);
      const ends = Effect.flatMap(verdict(askedBeside({ origin, proof }, { generation, account: "a", targetType: "other" }, tab)), ({ _tag }) => Effect.map(Clock.currentTimeMillis, (now) => ({ verdict: _tag, after: now / 1_000, openAtTheEnd: tabs.size })));
      const watching = yield* Effect.forkChild(ends);
      for (const address of addresses) {
        yield* shows("first", `${origin}${address}`);
        yield* TestClock.adjust(Duration.seconds(10));
      }
      yield* TestClock.adjust(Duration.minutes(30));
      const end = watching.pollUnsafe() === undefined ? undefined : yield* Fiber.join(watching);
      return { ...end, ...counts(), tabs: tabs.size };
    }).pipe(Effect.provide(TestClock.layer())),
  );

describe("a check beside the sign-in window", () => {
  test.each([0, 3, 8, 20, 25])("names the person although Chrome stood still for %i seconds after the arrival, and leaves no tab open", async (seconds) => {
    expect(await watched({ standsStill: [0, seconds] })).toMatchObject({ verdict: "SignedIn", probes: 1, tabs: 0 });
  });

  test("ends the attempt when Chrome never answers again, and sends no probe", async () => {
    const { after = 0, ...seen } = await watched({ standsStill: [0, Number.POSITIVE_INFINITY] });
    expect(seen).toMatchObject({ verdict: "ChromeSilent", probes: 0 });
    expect(after > 60 && after < 120).toBe(true);
  });

  test("ends the attempt within two minutes also when Chrome answered two checks with nobody and never again", async () => {
    const { after = 0, ...seen } = await watched({ standsStill: [20, Number.POSITIVE_INFINITY], probe: "nobody" }, ["/home", "/news", "/feed"]);
    expect(seen).toMatchObject({ verdict: "ChromeSilent", probes: 2, tabs: 0 });
    expect(after > 80 && after < 140).toBe(true);
  });

  test("leaves the window to the person when Chrome answers and the site never does, after 10 probes in less than 4 minutes", async () => {
    const { after = 0, ...seen } = await watched({ probe: "timeout" });
    expect(seen).toMatchObject({ verdict: "AsksNoMore", opens: 10, probes: 10, tabs: 0 });
    expect(after < 240).toBe(true);
  });

  test("counts a probe whose answer is lost as one of the 10", async () => {
    expect(await watched({ probe: "lost" })).toMatchObject({ verdict: "AsksNoMore", opens: 10, probes: 10, tabs: 0 });
  });

  test("leaves the window to the person when the page of the tab never loads, and sends no probe", async () => {
    expect(await watched({ loads: false })).toMatchObject({ verdict: "AsksNoMore", opens: 10, probes: 0, tabs: 0 });
  });

  test.each(["ERR_CONNECTION_REFUSED", "ERR_INTERNET_DISCONNECTED", "DNS_PROBE_FINISHED_NXDOMAIN"])("leaves the window to the person when Chrome shows %s for the site, after 10 tabs that wait for nothing and no probe", async (shows) => {
    const { after = 0, ...seen } = await watched({ shows });
    expect(seen).toMatchObject({ verdict: "AsksNoMore", opens: 10, probes: 0, tabs: 0 });
    expect(after < 60).toBe(true);
  });

  test.each(["net::ERR_CERT_AUTHORITY_INVALID", "ERR_CERT_AUTHORITY_INVALID", "ERR_SSL_PROTOCOL_ERROR", "ERR_RESPONSE_HEADERS_TOO_BIG", "HTTP ERROR 403", "ERR_SOMETHING_NEW"])("waits for the site in each of 10 tabs when Chrome shows %s, because something answered in its place", async (shows) => {
    const { after = 0, ...seen } = await watched({ shows });
    expect(seen).toMatchObject({ verdict: "AsksNoMore", opens: 10, probes: 0, tabs: 0 });
    expect(after >= 100).toBe(true);
  });

  test("leaves the window to the person after Chrome refused two tabs", async () => {
    const { after = 0, ...seen } = await watched({ refusesTabs: true });
    expect(seen).toMatchObject({ verdict: "AsksNoMore", opens: 0, probes: 0 });
    expect(after < 20).toBe(true);
  });

  test("opens no page of the site when Chrome never says that it refused a program, and leaves no tab open", async () => {
    expect(await watched({ refusesPrograms: false })).toMatchObject({ opens: 0, probes: 0, tabs: 0 });
  });

  test("asks three times and goes on waiting without a tab while nobody is signed in", async () => {
    expect(await watched({ probe: "nobody" })).toEqual({ opens: 3, probes: 3, tabs: 0 });
  });

  test("closes its tab when the person cancels during a check or while the tab closes, and the cancel waits for no answer of Chrome", async () => {
    const seen = await Effect.runPromise(
      Effect.gen(function* () {
        if (proof === undefined) return yield* Effect.die(new Error("The recipe declares no probe."));
        const cancelled = [];
        for (const { standsStill, cancels, refusesPrograms } of [
          { standsStill: [0, 0], cancels: 3, refusesPrograms: true },
          { standsStill: [2, 20], cancels: 3, refusesPrograms: true },
          { standsStill: [10, 40], cancels: 18, refusesPrograms: true },
          { standsStill: [0, 0], cancels: 3, refusesPrograms: false },
          { standsStill: [2, 20], cancels: 3, refusesPrograms: false },
        ] as const) {
          const began = yield* Clock.currentTimeMillis;
          const { generation, tabs } = yield* chromeThat({ standsStill: [began / 1_000 + standsStill[0], began / 1_000 + standsStill[1]], refusesPrograms, probe: "timeout" });
          const checking = yield* Effect.forkChild(askedBeside({ origin, proof }, { generation, account: "a", targetType: "other" }, yield* besideTab(generation, origin, new SessionUnavailable({ account: "a" }))));
          yield* TestClock.adjust(Duration.seconds(1));
          yield* TestClock.adjust(Duration.seconds(cancels - 1));
          const before = tabs.size;
          const cancelling = yield* Effect.forkChild(Fiber.interrupt(checking));
          yield* TestClock.adjust(Duration.millis(1));
          const atOnce = cancelling.pollUnsafe() !== undefined;
          yield* TestClock.adjust(Duration.seconds(30));
          cancelled.push({ before, atOnce, after: tabs.size });
        }
        return cancelled;
      }).pipe(Effect.provide(TestClock.layer())),
    );
    expect(seen).toEqual(Array.from({ length: 5 }, () => ({ before: 1, atOnce: true, after: 0 })));
  });

  test("has closed its tab by the time the person learns that the site limits the requests", async () => {
    expect(await watched({ probe: "limited" })).toMatchObject({ verdict: "AsksNoMore", opens: 1, probes: 1, openAtTheEnd: 0 });
  });
});
