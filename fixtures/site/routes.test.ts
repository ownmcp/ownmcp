import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { startSite } from "./harness.ts";
import { streamChunk, streamChunks } from "./site.ts";

let fixture: Awaited<ReturnType<typeof startSite>>;

beforeEach(async () => {
  fixture = await startSite();
});

afterEach(async () => {
  await fixture.close();
});

const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const weekdays = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

const instant = (weekday: string, day: string, month: string, year: number, time: string) => {
  const [hours, minutes, seconds] = time.split(":").map(Number);
  const at = Date.UTC(year, months.indexOf(month), Number(day), hours, minutes, seconds);
  return weekdays[new Date(at).getUTCDay()]?.startsWith(weekday) ? at : Number.NaN;
};

const datePatterns = {
  "imf-fixdate": /^([A-Z][a-z]{2}), (\d{2}) ([A-Z][a-z]{2}) (\d{4}) (\d{2}:\d{2}:\d{2}) GMT$/,
  rfc850: /^([A-Z][a-z]+day), (\d{2})-([A-Z][a-z]{2})-(\d{2}) (\d{2}:\d{2}:\d{2}) GMT$/,
  asctime: /^([A-Z][a-z]{2}) ([A-Z][a-z]{2}) ([ \d]\d) (\d{2}:\d{2}:\d{2}) (\d{4})$/,
} as const;

const parseRetryAfter = (form: keyof typeof datePatterns, value: string) => {
  const match = datePatterns[form].exec(value);
  if (match === null) return Number.NaN;
  const [, weekday = "", first = "", second = "", third = "", fourth = ""] = match;
  if (form === "imf-fixdate") return instant(weekday, first, second, Number(third), fourth);
  if (form === "rfc850") return instant(weekday, first, second, 2000 + Number(third), fourth);
  return instant(weekday, second.trim(), first, Number(fourth), third);
};

describe("fixture site routes", () => {
  test("answers 429 with Retry-After in each form, 120 seconds ahead", async () => {
    const { origin } = fixture.site;
    const earliest = Math.floor(Date.now() / 1000) * 1000;
    const seconds = await fetch(`${origin}/api/limited/seconds`);
    const dates = await Promise.all((["imf-fixdate", "rfc850", "asctime"] as const).map(async (form) => ({ form, response: await fetch(`${origin}/api/limited/${form}`) })));
    const latest = Date.now();

    expect(seconds.status).toBe(429);
    expect(seconds.headers.get("retry-after")).toBe("120");
    for (const { form, response } of dates) {
      const at = parseRetryAfter(form, response.headers.get("retry-after") ?? "");
      expect({ form, status: response.status, inWindow: at >= earliest + 120_000 && at <= latest + 120_000 }).toEqual({ form, status: 429, inWindow: true });
    }
    expect(await fixture.run(fixture.site.count("limited"))).toEqual({ requests: 4, effects: 0, misdirected: 0 });
  });

  test("redirects with 302, 307 and a chain to the second origin", async () => {
    const { origin, secondOrigin } = fixture.site;

    const found = await fetch(`${origin}/redirect/302`, { redirect: "manual" });
    const temporary = await fetch(`${origin}/redirect/307`, { method: "POST", body: "kept", redirect: "manual" });
    const chain = await fetch(`${origin}/redirect/chain`, { redirect: "manual" });
    const chainNext = await fetch(new URL(chain.headers.get("location") ?? "", origin), { redirect: "manual" });

    expect([found.status, found.headers.get("location")]).toEqual([302, `${secondOrigin}/landing`]);
    expect([temporary.status, temporary.headers.get("location")]).toEqual([307, `${secondOrigin}/landing`]);
    expect([chain.status, chain.headers.get("location")]).toEqual([302, "/redirect/chain/next"]);
    expect([chainNext.status, chainNext.headers.get("location")]).toEqual([307, `${secondOrigin}/landing`]);
    expect(await fixture.run(fixture.site.secondOriginRequests)).toBe(0);

    const followed = await fetch(`${origin}/redirect/chain`);

    expect([followed.status, await followed.text()]).toEqual([200, "second origin"]);
    expect(await fixture.run(fixture.site.secondOriginRequests)).toBe(1);
    expect((await fixture.run(fixture.site.count("redirect"))).requests).toBe(6);
  });

  test("redirects the probe routes to a checkpoint path, a login path, a checkpoint path on the second origin and both in turn", async () => {
    const { origin, secondOrigin } = fixture.site;
    const located = async (path: string) => {
      const response = await fetch(`${origin}${path}`, { redirect: "manual" });
      return [response.status, response.headers.get("location")];
    };

    expect(await located("/probe/checkpoint")).toEqual([302, "/checkpoint/challenge/token-7"]);
    expect(await located("/probe/login")).toEqual([302, "/login"]);
    expect(await located("/probe/foreign-checkpoint")).toEqual([302, `${secondOrigin}/checkpoint/challenge/token-7`]);
    expect([await located("/probe/alternate"), await located("/probe/alternate")]).toEqual([
      [302, "/checkpoint/challenge/token-7"],
      [302, "/login"],
    ]);
    expect(await fixture.run(fixture.site.secondOriginRequests)).toBe(0);
  });

  test("serves a service worker for the origin's root scope", async () => {
    const { origin } = fixture.site;

    const script = await fetch(`${origin}/sw.js`);
    const page = await fetch(`${origin}/worker`);

    expect(script.headers.get("content-type")).toStartWith("text/javascript");
    expect(script.headers.get("service-worker-allowed")).toBe("/");
    expect(await script.text()).toContain(`addEventListener("fetch"`);
    expect(await page.text()).toContain(`navigator.serviceWorker.register("/sw.js", { scope: "/" })`);
    expect(await fixture.run(fixture.site.count("worker"))).toEqual({ requests: 2, effects: 0, misdirected: 0 });
  });
});

describe("fixture site stream", () => {
  test("records a stream the client cancels apart from one the client reads to the end", async () => {
    const { origin } = fixture.site;
    const reader = (await fetch(`${origin}/api/stream`)).body?.getReader();
    await reader?.read();
    await reader?.cancel();
    await Bun.sleep(300);
    const cancelled = await fixture.run(fixture.site.streamEnds);
    const whole = await (await fetch(`${origin}/api/stream`)).arrayBuffer();
    await Bun.sleep(100);
    expect({ cancelled, whole: whole.byteLength, ends: await fixture.run(fixture.site.streamEnds), requests: (await fixture.run(fixture.site.count("stream"))).requests }).toEqual({
      cancelled: { cancelled: 1, completed: 0 },
      whole: streamChunk * streamChunks,
      ends: { cancelled: 1, completed: 1 },
      requests: 2,
    });
  }, 30_000);
});
