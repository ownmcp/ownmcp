import { describe, test } from "bun:test";
import { FixtureSite } from "@ownmcp/fixture-site";
import { Duration, Effect, Option, Schedule, Schema } from "effect";
import type { Generation } from "../supervisor.ts";
import { data, run, started } from "./chrome.ts";

const Created = Schema.Struct({ targetId: Schema.String });
const Attached = Schema.Struct({ sessionId: Schema.String });
const Evaluated = Schema.Struct({ result: Schema.Struct({ value: Schema.optionalKey(Schema.Unknown) }) });
const Processes = Schema.Struct({ processInfo: Schema.Array(Schema.Struct({ cpuTime: Schema.Number })) });

const metrics = { width: 1280, height: 720, deviceScaleFactor: 0, mobile: false };

type Step = (call: (method: string, params?: object) => Effect.Effect<unknown, unknown>, url: string) => Effect.Effect<unknown, unknown>;

type Variant = {
  readonly name: string;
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

const hidden = (background: boolean) => (url: string) => ({ url, background, hidden: true });

const variants: ReadonlyArray<Variant> = [
  { name: "0 bare hidden target, no emulation", create: hidden(true), before: [], navigate: false, after: [] },
  { name: "A lease order: create at url, then focus and metrics", create: hidden(true), before: [focus, metricsOf()], navigate: false, after: [] },
  { name: "A' lease order without metrics", create: hidden(true), before: [focus], navigate: false, after: [] },
  { name: "1 create at about:blank, focus and metrics, then navigate", create: hidden(true), before: [focus, metricsOf()], navigate: true, after: [] },
  { name: "1b as 1 with screenWidth and screenHeight", create: hidden(true), before: [focus, metricsOf({ screenWidth: 1280, screenHeight: 720 })], navigate: true, after: [] },
  { name: "1c as 1 with deviceScaleFactor 1", create: hidden(true), before: [focus, metricsOf({ deviceScaleFactor: 1 })], navigate: true, after: [] },
  { name: "1d navigate first, then focus and metrics", create: hidden(true), before: [], navigate: true, after: [focus, metricsOf()] },
  { name: "2 as 1 plus setVisibleSize", create: hidden(true), before: [focus, metricsOf(), visible], navigate: true, after: [] },
  { name: "3 as 1 plus setWebLifecycleState active", create: hidden(true), before: [focus, metricsOf()], navigate: true, after: [active] },
  { name: "4 as 1 plus startScreencast", create: hidden(true), before: [focus, metricsOf()], navigate: true, after: [screencast], cost: true },
  { name: "5 background false with hidden true", create: hidden(false), before: [focus, metricsOf()], navigate: true, after: [] },
  { name: "6 as 1 plus activateTarget", create: hidden(true), before: [focus, metricsOf()], navigate: true, after: [activate] },
  { name: "7 as 1 plus one captureScreenshot", create: hidden(true), before: [focus, metricsOf()], navigate: true, after: [shot] },
  { name: "cost baseline: as 1 without screencast", create: hidden(true), before: [focus, metricsOf()], navigate: true, after: [], cost: true },
];

const measure = `(async () => ({
  visibility: document.visibilityState,
  focus: document.hasFocus(),
  sizes: { inner: [innerWidth, innerHeight], outer: [outerWidth, outerHeight], screen: [screen.width, screen.height], visual: visualViewport ? [visualViewport.width, visualViewport.height] : null, client: [document.documentElement.clientWidth, document.documentElement.clientHeight] },
  sized: [innerWidth, innerHeight, outerWidth, outerHeight].every((size) => size > 0),
  frame: await new Promise((resolve) => { requestAnimationFrame(() => resolve(true)); setTimeout(() => resolve(false), 1500); }),
}))()`;

const outcome = <A>(effect: Effect.Effect<A, unknown>) =>
  Effect.match(effect, { onSuccess: (value) => ({ ok: value }), onFailure: (failure) => ({ failed: `${String(failure)} ${JSON.stringify(failure)}` }) });

const cpuOf = (browser: Generation) =>
  Effect.map(Effect.flatMap(browser.call("SystemInfo.getProcessInfo"), Schema.decodeUnknownEffect(Processes)), ({ processInfo }) => processInfo.reduce((sum, { cpuTime }) => sum + cpuTime, 0));

const probe = (variant: Variant, origin: string) =>
  Effect.scoped(
    Effect.gen(function* () {
      const directory = yield* data;
      const browser = yield* started(directory);
      const url = `${origin}/`;
      const created = yield* browser.call("Target.createTarget", variant.create(variant.navigate ? "about:blank" : url)).pipe(
        Effect.retry({ while: (failure) => failure._tag === "Refused", schedule: Schedule.spaced(Duration.millis(25)) }),
        Effect.timeoutOption(Duration.seconds(5)),
      );
      if (Option.isNone(created)) return { variant: variant.name, created: "refused for 5 s" };
      const { targetId } = yield* Schema.decodeUnknownEffect(Created)(created.value);
      const { sessionId } = yield* Effect.flatMap(browser.call("Target.attachToTarget", { targetId, flatten: true }), Schema.decodeUnknownEffect(Attached));
      const call = (method: string, params?: object) => (method === "Target.activateTarget" ? browser.call(method, { targetId }) : browser.call(method, params, sessionId));
      const steps: Array<{ readonly step: number; readonly result: unknown }> = [];
      for (const [step, run] of variant.before.entries()) steps.push({ step, result: yield* outcome(run(call, url)) });
      if (variant.navigate) steps.push({ step: -1, result: yield* outcome(navigate(call, url)) });
      const evaluate = (expression: string) =>
        Effect.map(Effect.flatMap(call("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }), Schema.decodeUnknownEffect(Evaluated)), ({ result }) => result.value);
      for (let tries = 0; tries < 100; tries++) {
        if ((yield* Effect.orElseSucceed(evaluate(`document.readyState === "complete" && location.origin === ${JSON.stringify(origin)}`), () => false)) === true) break;
        yield* Effect.sleep(Duration.millis(100));
      }
      for (const [step, run] of variant.after.entries()) steps.push({ step: 100 + step, result: yield* outcome(run(call, url)) });
      const layout = yield* outcome(call("Page.getLayoutMetrics"));
      const measured = yield* outcome(evaluate(measure));
      const cost = variant.cost === true ? yield* Effect.gen(function* () {
        const before = yield* cpuOf(browser);
        yield* Effect.sleep(Duration.seconds(10));
        return { cpuSecondsOver10s: (yield* cpuOf(browser)) - before };
      }) : undefined;
      const targets = yield* browser.call("Target.getTargets", { filter: [{}] });
      return { variant: variant.name, platform: process.platform, steps, measured, layout, cost, targets };
    }),
  );

describe("hidden target probe", () => {
  test("measures area and frames of a hidden target per variant", async () => {
    const results = await run(
      Effect.gen(function* () {
        const site = yield* FixtureSite;
        const out: Array<unknown> = [];
        for (const variant of variants) {
          const result = yield* outcome(probe(variant, site.origin));
          console.info("HIDDEN-PROBE", JSON.stringify(result));
          out.push(result);
        }
        return out;
      }),
    );
    console.info("HIDDEN-PROBE-DONE", results.length);
  }, 600_000);
});
