import path from "node:path";
import { Clock, Effect, Layer, Logger, ManagedRuntime } from "effect";
import { FixtureSite, fixedPorts, layerWith } from "../../../../fixtures/site/site.ts";
import { chromeBrowser, type ConnectOptions } from "../../../engine/test/connect-engine.ts";
import { closeByPerson, evaluateIn, settles, signedInAs } from "../../../engine/test/fixture/person.ts";
import { watching } from "../../../engine/test/platform-engine.ts";
import { scratch } from "../../../engine/test/harness.ts";
import { silentChrome } from "../../../engine/test/silent-chrome.ts";
import type { Person } from "./start.ts";

const checksAtMost = 1_000;

const clockAhead = () => {
  const real = Clock.Clock.defaultValue();
  let ahead = 0;
  const millis = () => real.currentTimeMillisUnsafe() + ahead;
  const nanos = () => real.currentTimeNanosUnsafe() + BigInt(ahead) * 1_000_000n;
  const clock: Clock.Clock = {
    currentTimeMillisUnsafe: millis,
    currentTimeMillis: Effect.sync(millis),
    currentTimeNanosUnsafe: nanos,
    currentTimeNanos: Effect.sync(nanos),
    monotonicTimeNanosUnsafe: () => real.monotonicTimeNanosUnsafe(),
    monotonicTimeNanos: Effect.sync(() => real.monotonicTimeNanosUnsafe()),
    sleep: (duration) => real.sleep(duration),
  };
  return { clock, pass: (seconds: number) => void (ahead += seconds * 1_000) };
};

export const chromeOnSite = async (root: string, silentCheck: boolean) => {
  const runtime = ManagedRuntime.make(Layer.merge(layerWith({ ports: fixedPorts }), Logger.layer([])));
  const site = await runtime.runPromise(FixtureSite);
  const watch = watching();
  const { clock, pass } = clockAhead();
  const silent = silentCheck ? await silentChrome(path.join(scratch("interface-chrome"), "bin")) : undefined;
  const options: ConnectOptions = { chromes: silent?.chromes ?? "installed", clock };
  const newest = () => {
    const generation = watch.watched().at(-1);
    const page = generation?.made.find((made) => !generation.closed.includes(made));
    if (generation === undefined || page === undefined) throw new Error("No page of Chrome is open.");
    return { generation, page };
  };
  return {
    browser: chromeBrowser(root, watch.instrument),
    options,
    signsIn: async (person: Person) => {
      const window = newest();
      await settles(async () => (await evaluateIn(window, "location.origin")) === site.origin, "The page of the sign-in window");
      if (person !== "nobody") await evaluateIn(window, signedInAs(person));
      silent?.silence(checksAtMost);
      const ended = () => watch.watched().some(({ pid, stopped }) => pid === window.generation.pid && stopped);
      for (let press = 0; press < 6 && !ended(); press++) {
        await closeByPerson(window.generation, window.page);
        await Bun.sleep(1_000);
      }
    },
    signsOut: () => evaluateIn(newest(), `fetch("/session", { method: "DELETE" }).then(({ status }) => status)`),
    answers: () => silent?.silence(0),
    pass,
    close: () => runtime.dispose(),
  };
};
