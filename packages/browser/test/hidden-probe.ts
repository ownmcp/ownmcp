import { describe, test } from "bun:test";
import { FixtureSite } from "@ownmcp/fixture-site";
import { Duration, Effect, Option, Schedule, Schema } from "effect";
import { locate } from "../locator.ts";
import { legacyLayout } from "../profile.ts";
import { type Generation, generation } from "../supervisor.ts";
import { data, run } from "./chrome.ts";

const Created = Schema.Struct({ targetId: Schema.String });
const Attached = Schema.Struct({ sessionId: Schema.String });
const Evaluated = Schema.Struct({ result: Schema.Struct({ value: Schema.optionalKey(Schema.Unknown) }) });
const Processes = Schema.Struct({ processInfo: Schema.Array(Schema.Struct({ cpuTime: Schema.Number })) });
const Window = Schema.Struct({ windowId: Schema.Number });
const Measured = Schema.Struct({ userAgent: Schema.String });

const metrics = { width: 1280, height: 720, deviceScaleFactor: 0, mobile: false };

type Call = (method: string, params?: object) => Effect.Effect<unknown, unknown>;
type Step = (call: Call, url: string) => Effect.Effect<unknown, unknown>;
type Launch = "default" | "headless" | "offscreen";

type Variant = {
  readonly name: string;
  readonly launch: Launch;
  readonly create: (url: string) => object;
  readonly before: ReadonlyArray<Step>;
  readonly navigate: boolean;
  readonly after: ReadonlyArray<Step>;
  readonly cost?: boolean;
};

const focus: Step = (call) => call("Emulation.setFocusEmulationEnabled", { enabled: true });
const metricsOf =
  (extra: object = {}): Step =>
  (call) =>
    call("Emulation.setDeviceMetricsOverride", { ...metrics, ...extra });
const visible: Step = (call) => call("Emulation.setVisibleSize", { width: 1280, height: 720 });
const active: Step = (call) => call("Page.setWebLifecycleState", { state: "active" });
const screencast: Step = (call) => call("Page.startScreencast", { format: "jpeg", quality: 10, everyNthFrame: 1 });
const navigate: Step = (call, url) => Effect.andThen(call("Page.enable"), call("Page.navigate", { url }));
const shot: Step = (call) => Effect.map(call("Page.captureScreenshot", { format: "jpeg", quality: 10 }), (value) => JSON.stringify(value).length);
const activate: Step = (call) => call("Target.activateTarget");
const offscreen: Step = (call) =>
  Effect.flatMap(Effect.flatMap(call("Browser.getWindowForTarget"), Schema.decodeUnknownEffect(Window)), ({ windowId }) =>
    call("Browser.setWindowBounds", { windowId, bounds: { left: -32000, top: -32000, windowState: "normal" } }),
  );

const hidden = (background: boolean) => (url: string) => ({ url, background, hidden: true });
const page = (url: string) => ({ url, background: false });
const windowed = (url: string) => ({ url, newWindow: true, background: false });
const lease = [focus, metricsOf()];

const variants: ReadonlyArray<Variant> = [
  { name: "R normal page in a window, no emulation", launch: "default", create: page, before: [], navigate: false, after: [] },
  { name: "0 bare hidden target, no emulation", launch: "default", create: hidden(true), before: [], navigate: false, after: [] },
  { name: "A lease order: hidden target at url, then focus and metrics", launch: "default", create: hidden(true), before: lease, navigate: false, after: [] },
  { name: "A' lease order without metrics", launch: "default", create: hidden(true), before: [focus], navigate: false, after: [] },
  { name: "1 hidden at about:blank, focus and metrics, then navigate", launch: "default", create: hidden(true), before: lease, navigate: true, after: [] },
  { name: "1b as 1 with screenWidth and screenHeight", launch: "default", create: hidden(true), before: [focus, metricsOf({ screenWidth: 1280, screenHeight: 720 })], navigate: true, after: [] },
  { name: "1c as 1 with deviceScaleFactor 1", launch: "default", create: hidden(true), before: [focus, metricsOf({ deviceScaleFactor: 1 })], navigate: true, after: [] },
  { name: "1d navigate first, then focus and metrics", launch: "default", create: hidden(true), before: [], navigate: true, after: lease },
  { name: "2 as 1 plus setVisibleSize", launch: "default", create: hidden(true), before: [...lease, visible], navigate: true, after: [] },
  { name: "3 as 1 plus setWebLifecycleState active after load", launch: "default", create: hidden(true), before: lease, navigate: true, after: [active] },
  { name: "4 as 1 plus startScreencast after load", launch: "default", create: hidden(true), before: lease, navigate: true, after: [screencast], cost: true },
  { name: "5 background false with hidden true", launch: "default", create: hidden(false), before: lease, navigate: true, after: [] },
  { name: "6 as 1 plus activateTarget", launch: "default", create: hidden(true), before: lease, navigate: true, after: [activate] },
  { name: "7 as 1 plus one captureScreenshot after load", launch: "default", create: hidden(true), before: lease, navigate: true, after: [shot] },
  { name: "cost baseline: as 1 without screencast", launch: "default", create: hidden(true), before: lease, navigate: true, after: [], cost: true },
  { name: "H1 headless=new with the normal user agent, page target, focus and metrics", launch: "headless", create: (url) => ({ url }), before: lease, navigate: false, after: [] },
  { name: "H1' headless=new with the normal user agent, page target, no emulation", launch: "headless", create: (url) => ({ url }), before: [], navigate: false, after: [] },
  { name: "H2 headless=new with the normal user agent, hidden target, focus and metrics", launch: "headless", create: hidden(true), before: lease, navigate: false, after: [] },
  { name: "W1 window-position -32000,-32000, page in a new window, no emulation", launch: "offscreen", create: windowed, before: [], navigate: false, after: [] },
  { name: "W2 as W1 plus setWindowBounds -32000,-32000, focus and metrics", launch: "offscreen", create: windowed, before: lease, navigate: false, after: [offscreen] },
];

const measure = `(async () => ({
  visibility: document.visibilityState,
  focus: document.hasFocus(),
  inner: [innerWidth, innerHeight],
  outer: [outerWidth, outerHeight],
  screen: [screen.width, screen.height],
  avail: [screen.availWidth, screen.availHeight],
  sized: [innerWidth, innerHeight, outerWidth, outerHeight].every((size) => size > 0),
  frame: await new Promise((resolve) => { requestAnimationFrame(() => resolve(true)); setTimeout(() => resolve(false), 1500); }),
  webdriver: navigator.webdriver,
  languages: navigator.languages,
  userAgent: navigator.userAgent,
  brands: navigator.userAgentData ? navigator.userAgentData.brands.map(({ brand }) => brand) : null,
}))()`;

const outcome = <A, R>(effect: Effect.Effect<A, unknown, R>) =>
  Effect.match(effect, { onSuccess: (value) => ({ ok: value }), onFailure: (failure) => ({ failed: `${String(failure)} ${JSON.stringify(failure)}` }) });

const cpuOf = (browser: Generation) =>
  Effect.map(Effect.flatMap(browser.call("SystemInfo.getProcessInfo"), Schema.decodeUnknownEffect(Processes)), ({ processInfo }) => processInfo.reduce((sum, { cpuTime }) => sum + cpuTime, 0));

const flagsOf = (launch: Launch, userAgent: string | undefined) => {
  if (launch === "offscreen") return ["--window-position=-32000,-32000"];
  if (launch === "default") return [];
  return userAgent === undefined ? ["--headless=new"] : ["--headless=new", `--user-agent=${userAgent.replace("HeadlessChrome/", "Chrome/")}`];
};

const probe = (variant: Variant, origin: string, userAgent: string | undefined) =>
  Effect.scoped(
    Effect.gen(function* () {
      const directory = yield* data;
      const { executable } = yield* locate;
      const flags = flagsOf(variant.launch, userAgent);
      const browser = yield* generation({ executable, layout: legacyLayout(directory), admission: Effect.void, flags });
      const url = `${origin}/`;
      const created = yield* browser.call("Target.createTarget", variant.create(variant.navigate ? "about:blank" : url)).pipe(
        Effect.retry({ while: (failure) => failure._tag === "Refused" && failure.detail.includes("remote debugging"), schedule: Schedule.spaced(Duration.millis(25)) }),
        Effect.timeoutOption(Duration.seconds(5)),
        Effect.result,
      );
      if (created._tag === "Failure") return { variant: variant.name, flags, created: `refused: ${JSON.stringify(created.failure)}` };
      if (Option.isNone(created.success)) return { variant: variant.name, flags, created: "refused for 5 s" };
      const { targetId } = yield* Schema.decodeUnknownEffect(Created)(created.success.value);
      const { sessionId } = yield* Effect.flatMap(browser.call("Target.attachToTarget", { targetId, flatten: true }), Schema.decodeUnknownEffect(Attached));
      const call: Call = (method, params) =>
        method === "Target.activateTarget" || method === "Browser.getWindowForTarget"
          ? browser.call(method, { targetId })
          : method.startsWith("Browser.")
            ? browser.call(method, params)
            : browser.call(method, params, sessionId);
      const steps: Array<{ readonly step: number; readonly result: unknown }> = [];
      for (const [step, act] of variant.before.entries()) steps.push({ step, result: yield* outcome(act(call, url)) });
      if (variant.navigate) steps.push({ step: -1, result: yield* outcome(navigate(call, url)) });
      const evaluate = (expression: string) =>
        Effect.map(Effect.flatMap(call("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }), Schema.decodeUnknownEffect(Evaluated)), ({ result }) => result.value);
      for (let tries = 0; tries < 100; tries++) {
        if ((yield* Effect.orElseSucceed(evaluate(`document.readyState === "complete" && location.origin === ${JSON.stringify(origin)}`), () => false)) === true) break;
        yield* Effect.sleep(Duration.millis(100));
      }
      for (const [step, act] of variant.after.entries()) steps.push({ step: 100 + step, result: yield* outcome(act(call, url)) });
      const window = yield* outcome(call("Browser.getWindowForTarget"));
      const measured = yield* outcome(evaluate(measure));
      const cost = variant.cost === true
        ? yield* Effect.gen(function* () {
            const before = yield* cpuOf(browser);
            yield* Effect.sleep(Duration.seconds(10));
            return { cpuSecondsOver10s: (yield* cpuOf(browser)) - before };
          })
        : undefined;
      const targets = yield* browser.call("Target.getTargets", { filter: [{}] });
      return { variant: variant.name, platform: process.platform, flags, steps, measured, window, cost, targets };
    }),
  );

describe("hidden target probe", () => {
  test("measures area, frames and coherence of a hidden target per variant", async () => {
    const results = await run(
      Effect.gen(function* () {
        const site = yield* FixtureSite;
        const out: Array<unknown> = [];
        let userAgent: string | undefined;
        for (const variant of variants) {
          const result = yield* outcome(probe(variant, site.origin, userAgent));
          if (variant.launch === "default" && userAgent === undefined && "ok" in result && "measured" in result.ok && result.ok.measured !== undefined && "ok" in result.ok.measured) {
            const decoded = Schema.decodeUnknownOption(Measured)(result.ok.measured.ok);
            if (Option.isSome(decoded)) userAgent = decoded.value.userAgent;
          }
          console.info("HIDDEN-PROBE", JSON.stringify(result));
          out.push(result);
        }
        return out;
      }),
    );
    console.info("HIDDEN-PROBE-DONE", results.length);
  }, 900_000);
});
