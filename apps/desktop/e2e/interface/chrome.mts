import path from "node:path";
import { Clock, Effect } from "effect";
import { fixedPorts } from "../../../../fixtures/site/site.ts";
import { chromeBrowser, type ConnectOptions } from "../../../engine/test/connect-engine.ts";
import { behindFront, type Front } from "../../../engine/test/fixture/harness.ts";
import { closeByPerson, evaluateIn, settles, signedInAs } from "../../../engine/test/fixture/person.ts";
import { watching } from "../../../engine/test/platform-engine.ts";
import { canonical, processTable, profilesOf } from "../../../../packages/browser/processes.ts";
import type { Person } from "./start.ts";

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

export const chromesIn = async (root: string) => {
  const inside = canonical(process.platform, root) + path.sep;
  const rows = await Effect.runPromise(processTable());
  return rows.filter((row) => !row.zombie && row.args?.some((arg) => arg.startsWith("--type=")) === false && profilesOf(process.platform, row)?.some((profile) => canonical(process.platform, profile).startsWith(inside))).length;
};

const siteOrigin = `http://127.0.0.1:${fixedPorts.origin}`;

const heldFront = async () => {
  const ready = Promise.withResolvers<Front>();
  const over = Promise.withResolvers<void>();
  const served = behindFront((front) => (ready.resolve(front), over.promise));
  return {
    front: await Promise.race([ready.promise, served.then(() => Promise.reject(new Error("The site ended.")))]),
    close: () => (over.resolve(), served),
  };
};

export const chromeOnSite = async (root: string) => {
  const { front, close } = await heldFront();
  const watch = watching();
  const { clock, pass } = clockAhead();
  const options: ConnectOptions = { chromes: "installed", clock };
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
      await settles(async () => (await evaluateIn(window, "location.origin")) === siteOrigin, "The page of the sign-in window");
      if (person !== "nobody") await evaluateIn(window, signedInAs(person));
      const ended = () => watch.watched().some(({ chrome, stopped }) => chrome === window.generation.chrome && stopped);
      for (let press = 0; press < 6 && !ended(); press++) {
        await closeByPerson(window.generation, window.page);
        await Bun.sleep(1_000);
      }
    },
    asksToWait: async (seconds: number) => {
      const window = newest();
      await settles(async () => (await evaluateIn(window, "location.origin")) === siteOrigin, "The page of the sign-in window");
      const asked = Promise.withResolvers<void>();
      const answer = async () => (asked.resolve(), new Response(null, { status: 429, headers: { "retry-after": String(seconds) } }));
      await front.during({ matches: (method, url) => method === "GET" && url.pathname === "/session", answer }, async () => {
        await evaluateIn(window, `void (location.href = "/next")`);
        await asked.promise;
      });
    },
    signsOut: () => evaluateIn(newest(), `fetch("/session", { method: "DELETE" }).then(({ status }) => status)`),
    pass,
    close,
  };
};
