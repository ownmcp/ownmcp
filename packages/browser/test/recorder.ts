import { describe, expect, test } from "bun:test";
import { memoryCustodian } from "@ownmcp.dev/core/redact";
import { FixtureSite } from "@ownmcp.dev/fixture-site";
import { Duration, Effect } from "effect";
import { type ActionSeen, makeMarks, type Observation, type Receipt, record, type RecorderOptions } from "../authoring/recorder.ts";
import type { Generation } from "../supervisor.ts";
import { data, opened, printSamplesAtTheEnd, run, signIn, started, waitFor } from "./chrome.ts";
import { mixed } from "./feed.ts";

printSamplesAtTheEnd();

const mebibyte = 1024 * 1024;

type Page = Effect.Success<ReturnType<typeof opened>>;

type Options = Partial<Pick<RecorderOptions<never>, "navigates" | "typed" | "automatic">>;

const recording = <A>(browser: Generation, page: Page, options: Options, during: Effect.Effect<A, unknown>, action: (seen: A) => Partial<ActionSeen> = () => ({})) =>
  Effect.scoped(
    Effect.gen(function* () {
      const requests: Array<Observation> = [];
      const recorder = yield* record<never>({
        generation: browser,
        target: page.targetId,
        navigates: false,
        typed: [],
        required: ["accounts"],
        custodians: Effect.succeed([memoryCustodian("accounts", [])]),
        marks: makeMarks("s"),
        ...options,
        sink: { request: (request) => Effect.sync(() => void requests.push(request)), observed: () => Effect.void, stopped: Effect.never },
      });
      const startedAt = Date.now();
      const seen = yield* during;
      return { requests, receipt: yield* recorder.end({ startedAt, listeners: [], ...action(seen) }), seen };
    }),
  );

const at = (path: string) =>
  Effect.gen(function* () {
    const site = yield* FixtureSite;
    const browser = yield* started(yield* data);
    const page = yield* opened(browser, site.origin);
    yield* page.evaluate(`location.href = ${JSON.stringify(path)}`);
    yield* page.until(`location.pathname === ${JSON.stringify(path)} && document.readyState === "complete"`);
    return { site, browser, page };
  });

const withoutIcon = (requests: ReadonlyArray<Observation>, origin: string) => requests.filter(({ address }) => address !== `${origin}/favicon.ico`);

const pathsOf = (requests: ReadonlyArray<Observation>, origin: string) => withoutIcon(requests, origin).map(({ address }) => address?.replace(origin, ""));

const candidatesOf = ({ candidates }: Receipt) => candidates.filter(({ path }) => path !== "/favicon.ico");

const firstTo = (requests: ReadonlyArray<Observation>, address: string) => requests.find((request) => request.address === address)?.reference;

describe("a recording in Chrome", () => {
  test("keeps JSON with a version in its type and bytes that are text, and leaves other bytes out with their size", async () => {
    const reply = "application/vnd.shop.normalized+json+2.1";
    const bytes = "application/octet-stream";
    const text = `1:{"title":"Grüße","session_token":"${mixed}"}\n`;
    const binary = Uint8Array.from({ length: 256 }, (_, byte) => byte);
    const bodies: Readonly<Record<string, readonly [string, string | Uint8Array<ArrayBuffer>]>> = { "/reply": [reply, `{"title":"Chair","session_token":"${mixed}"}`], "/parts": [bytes, text], "/binary": [bytes, binary], "/named": [`${bytes}; charset=utf-8`, binary] };
    const { requests, origin } = await run(
      Effect.gen(function* () {
        const server = yield* Effect.acquireRelease(
          Effect.sync(() =>
            Bun.serve({
              port: 0,
              hostname: "127.0.0.1",
              fetch: async (request) => {
                await request.arrayBuffer();
                const [type, body] = bodies[new URL(request.url).pathname] ?? ["text/html", "<h1>Shop</h1>"];
                return new Response(body, { headers: { "content-type": type } });
              },
            }),
          ),
          (running) => Effect.promise(() => running.stop(true)),
        );
        const browser = yield* started(yield* data);
        const page = yield* opened(browser, server.url.origin);
        const sends = (body: string) => `fetch("/", { method: "POST", headers: { "content-type": "${bytes}" }, body: ${body} }).then((response) => response.text())`;
        const { requests: seen } = yield* recording(
          browser,
          page,
          {},
          page.evaluate(`(async () => { for (const path of ${JSON.stringify(Object.keys(bodies))}) await (await fetch(path)).arrayBuffer(); await ${sends(JSON.stringify(text))}; await ${sends("Uint8Array.from({ length: 256 }, (_, byte) => byte)")}; })()`),
        );
        return { requests: withoutIcon(seen, server.url.origin), origin: server.url.origin };
      }),
    );
    const kept = `1:{"title":"Grüße","session_token":"[redacted:known:s:1]"}\n`;
    expect(requests.map(({ address, sent, received, size }): unknown => [address?.replace(origin, ""), "text" in sent ? sent.text : sent.state, "text" in received ? received.text : received.state, size])).toEqual([
      ["/reply", "absent", `{"title":"Chair","session_token":"[redacted:known:s:1]"}`, undefined],
      ["/parts", "absent", kept, undefined],
      ["/binary", "absent", "unsupported", 256],
      ["/named", "absent", "unsupported", 256],
      ["/", kept, "<h1>Shop</h1>", undefined],
      ["/", "unsupported", "<h1>Shop</h1>", undefined],
    ]);
  });

  test("holds nothing of the typed text of a field that asks after each key", async () => {
    const typed = "hello wor";
    const { stored, paths, states } = await run(
      Effect.gen(function* () {
        const { site, browser, page } = yield* at("/typing");
        yield* page.evaluate(`document.querySelector("#search").focus()`);
        const { requests, receipt } = yield* recording(
          browser,
          page,
          { typed: [typed] },
          Effect.gen(function* () {
            for (const text of typed) yield* browser.call("Input.insertText", { text }, page.sessionId);
            yield* waitFor("the answers", site.count("typing"), ({ requests: count }) => count === 4 * typed.length);
            yield* Effect.sleep(Duration.millis(300));
          }),
        );
        return { stored: JSON.stringify([requests, receipt]), paths: pathsOf(requests, site.origin).slice(-4), states: new Set(withoutIcon(requests, site.origin).flatMap(({ sent, received }) => [sent.state, received.state])) };
      }),
    );
    for (let length = 3; length <= typed.length; length += 1) for (const written of [typed.slice(0, length), encodeURIComponent(typed.slice(0, length)), typed.slice(0, length).replaceAll(" ", "+")]) expect(stored).not.toContain(written);
    expect(paths.toSorted()).toEqual(["/typing/form", "/typing/json", "/typing/path/[typed]", "/typing/query?lang=en&q=[typed]"]);
    expect(states).toEqual(new Set(["absent", "complete"]));
  });

  test("gives a batch one position per element, and nothing is sent again", async () => {
    const seen = await run(
      Effect.gen(function* () {
        const { site, browser, page } = yield* at("/typing");
        const { requests, receipt } = yield* recording(browser, page, {}, page.evaluate(`step().then((response) => response.text())`));
        return { batch: firstTo(requests, `${site.origin}/api/batch`), candidates: candidatesOf(receipt), counts: [yield* site.count("batch"), yield* site.count("counter-one"), yield* site.count("counter-two")].map(({ requests, effects }) => [requests, effects]) };
      }),
    );
    expect(seen.candidates).toMatchObject([{ reference: seen.batch, evidence: "batch", method: "POST", path: "/api/batch", positions: 2 }]);
    expect(seen.counts).toEqual([[1, 0], [1, 1], [1, 1]]);
  });

  test("goes with a navigation into its document, has an entry per redirect and proposes the first request with the rule on", async () => {
    const { paths, statuses, first, receipt } = await run(
      Effect.gen(function* () {
        const { site, browser, page } = yield* at("/typing");
        const address = `${site.origin}/probe/login#part`;
        const { requests, receipt: end } = yield* recording(
          browser,
          page,
          { navigates: true, automatic: true },
          Effect.gen(function* () {
            const navigation = yield* browser.call("Page.navigate", { url: address }, page.sessionId);
            yield* page.until(`location.pathname === "/login" && document.readyState === "complete"`);
            yield* page.evaluate(`fetch("/open/status").then((response) => response.text())`);
            return String(Reflect.get(Object(navigation), "loaderId"));
          }),
          (loader) => ({ navigation: { loader, address } }),
        );
        return { paths: pathsOf(requests, site.origin), statuses: withoutIcon(requests, site.origin).map(({ status }) => status), first: firstTo(requests, `${site.origin}/probe/login`), receipt: end };
      }),
    );
    expect(paths.slice(0, 2)).toEqual(["/probe/login", "/login"]);
    expect(paths).toContain("/open/status");
    expect(statuses.slice(0, 2)).toEqual([302, 200]);
    expect([receipt.proposed, receipt.closed]).toEqual([first, "ended"]);
  });

  test("holds what a worker of the document asks for", async () => {
    const paths = await run(
      Effect.gen(function* () {
        const { site, browser, page } = yield* at("/typing");
        const script = `setInterval(() => fetch(${JSON.stringify(`${site.origin}/open/status`)}).then((response) => response.text()), 50)`;
        const { requests } = yield* recording(
          browser,
          page,
          {},
          Effect.andThen(page.evaluate(`void (globalThis.worker = new Worker(URL.createObjectURL(new Blob([${JSON.stringify(script)}]))))`), waitFor("the worker's requests", site.count("status"), ({ requests: count }) => count >= 10, Duration.seconds(15))),
        );
        return new Set(pathsOf(requests, site.origin));
      }),
    );
    expect(paths).toEqual(new Set(["/open/status"]));
  });

  test("ends with the document when a click leaves it", async () => {
    const receipt = await run(
      Effect.gen(function* () {
        const { browser, page } = yield* at("/typing");
        const { receipt: end } = yield* recording(browser, page, {}, Effect.andThen(page.evaluate(`location.href = "/home"`), page.until(`location.pathname === "/home" && document.readyState === "complete"`)));
        return end;
      }),
    );
    expect([receipt.closed, candidatesOf(receipt).map(({ path }) => path)]).toEqual(["left", ["/home"]]);
  });

  test("has no cookie of the session, neither from the answer nor from a header", async () => {
    const { stored, held } = await run(
      Effect.gen(function* () {
        const { site, browser, page } = yield* at("/typing");
        const { requests } = yield* recording(browser, page, {}, Effect.andThen(signIn(page, "a"), page.evaluate(`fetch("/session").then((response) => response.text())`)));
        const cookies = yield* browser.call("Network.getCookies", { urls: [site.origin] }, page.sessionId);
        return { stored: JSON.stringify(requests), held: (Reflect.get(Object(cookies), "cookies") as ReadonlyArray<{ readonly value: string }>).map(({ value }) => value) };
      }),
    );
    expect(held).toHaveLength(2);
    for (const value of held) expect(stored).not.toContain(value);
    expect(stored).toContain("/session");
  });

  test.each([
    ["the next document", `location.href = "/home"`, `globalThis`],
    ["a tab that the page opens", `void (globalThis.opened = window.open("/home"))`, `globalThis.opened`],
  ])("masks what an answer issues when %s uses it", async (_, expression, user) => {
    const issued = mixed;
    const stored = await run(
      Effect.gen(function* () {
        const { site, browser, page } = yield* at("/typing");
        const ready = `${user}.location.pathname === "/home" && ${user}.document.readyState === "complete"`;
        const { requests } = yield* recording(
          browser,
          page,
          {},
          Effect.gen(function* () {
            yield* page.evaluate(`fetch("/typing/json", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: "${issued}" }) }).then((response) => response.text())`);
            yield* browser.call("Runtime.evaluate", { expression, userGesture: true }, page.sessionId);
            yield* page.until(ready);
            yield* Effect.sleep(Duration.millis(300));
            yield* page.evaluate(`${user}.fetch("/open/status", { headers: { authorization: "Bearer ${issued}" } }).then((response) => response.text())`);
          }),
        );
        expect(pathsOf(requests, site.origin)).toContain("/typing/json");
        return JSON.stringify(requests);
      }),
    );
    expect(stored).not.toContain(issued);
    expect(stored).toContain("[redacted:known]");
  });

  test.each([
    ["a click with Ctrl", { button: "left", buttons: 1, modifiers: process.platform === "darwin" ? 4 : 2 }],
    ["a click with Shift", { button: "left", buttons: 1, modifiers: 8 }],
    ["the middle button", { button: "middle", buttons: 4 }],
  ])("masks what an answer issues when a tab uses it that %s opens", async (_, click) => {
    const { requests, receipt } = await run(
      Effect.gen(function* () {
        const { site, browser, page } = yield* at("/typing");
        const asks = `<script>setInterval(() => fetch(${JSON.stringify(`${site.origin}/open/status`)}, { headers: { authorization: "Bearer ${mixed}" } }), 100)</script>`;
        const link = `Object.assign(document.createElement("a"), { href: URL.createObjectURL(new Blob([${JSON.stringify(asks).replaceAll("<", "\\u003c")}], { type: "text/html" })), textContent: "x", style: "position:fixed;inset:0;z-index:9" })`;
        return yield* recording(
          browser,
          page,
          {},
          Effect.gen(function* () {
            yield* page.evaluate(`fetch("/typing/json", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: "${mixed}" }) }).then((response) => response.text())`);
            yield* page.evaluate(`document.body.append(${link})`);
            yield* page.evaluate(`for (const name of ["click", "auxclick"]) addEventListener(name, () => void (globalThis.isClicked = true), true)`);
            while ((yield* page.evaluate(`globalThis.isClicked === true`)) !== true) for (const type of ["mousePressed", "mouseReleased"]) yield* browser.call("Input.dispatchMouseEvent", { type, x: 50, y: 50, clickCount: 1, ...click }, page.sessionId);
            yield* waitFor("the requests of the tab", site.count("status"), ({ requests: count }) => count >= 3, Duration.seconds(15));
          }),
        );
      }),
    );
    expect(receipt.unheard).toBe(0);
    expect(JSON.stringify(requests)).not.toContain(mixed);
    expect(JSON.stringify(requests)).toContain("[redacted:known");
  });

  test.each([
    ["worker", 24, 15, `const one = new Worker(URL.createObjectURL(new Blob(["postMessage(0)"]))); kept.push(one); one.onmessage = () => { left.delete(number); one.terminate(); };`],
    ["frame of another site", 12, 80, `const one = Object.assign(document.createElement("iframe"), { src: OTHER }); one.onload = () => { left.delete(number); one.remove(); }; document.body.append(one);`],
    ["worklet", 24, 15, `const one = new OfflineAudioContext(1, 1, 8000); one.audioWorklet.addModule(URL.createObjectURL(new Blob([""], { type: "text/javascript" }))).then(() => left.delete(number));`],
  ])("lets each %s go on, also around the end of a recording and when nobody ends it", async (_, rounds, gap, starts) => {
    const left = await run(
      Effect.gen(function* () {
        const { site, browser, page } = yield* at("/typing");
        const other = JSON.stringify(`${site.origin.replace("127.0.0.1", "localhost")}/open/status`);
        yield* page.evaluate(`globalThis.left = new Set(); globalThis.kept = []; globalThis.count = 0; void (globalThis.more = setInterval(() => { if (left.size >= 4) return; const number = (count += 1); left.add(number); ${starts.replace("OTHER", other)} }, ${gap}))`);
        const pause = (round: number) => Effect.sleep(Duration.millis((round % 8) * 5));
        for (let round = 0; round < rounds || (round < 5 * rounds && (yield* page.evaluate(`count <= 10`)) === true); round += 1) {
          if (round % 3 === 0) yield* Effect.scoped(Effect.andThen(record<never>({ generation: browser, target: page.targetId, navigates: false, typed: [], required: [], custodians: Effect.succeed([]), marks: makeMarks("s"), sink: { request: () => Effect.void, observed: () => Effect.void, stopped: Effect.never } }), pause(round)));
          else yield* recording(browser, page, {}, pause(round));
        }
        yield* page.evaluate(`clearInterval(more); new Promise((resolve) => { const since = Date.now(); const look = setInterval(() => { if (left.size > 0 && Date.now() - since < 10_000) return; clearInterval(look); resolve(); }, 50); })`);
        return yield* page.evaluate(`[count > 10, left.size]`);
      }),
    );
    expect(left).toEqual([true, 0]);
  });

  test.each([
    ["Chrome blocks a tab", `void window.open("/home")`, false],
    ["an empty tab opens and closes", `window.open("").close()`, true],
    ["a tab opens without a word to its opener", `void window.open("/home", "_blank", "noopener")`, true],
  ] as const)("holds the whole answer when %s", async (_, expression, userGesture) => {
    const { requests, receipt } = await run(
      Effect.gen(function* () {
        const { browser, page } = yield* at("/typing");
        return yield* recording(
          browser,
          page,
          {},
          Effect.gen(function* () {
            yield* page.evaluate(`fetch("/typing/json", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: "plain" }) }).then((response) => response.text())`);
            yield* browser.call("Runtime.evaluate", { expression, userGesture }, page.sessionId);
          }),
        );
      }),
    );
    expect(receipt.unheard).toBe(0);
    expect(requests.some(({ received }) => "text" in received)).toBe(true);
  });

  test("masks what an answer issues when a worker of a worker uses it", async () => {
    const issued = mixed;
    const stored = await run(
      Effect.gen(function* () {
        const { site, browser, page } = yield* at("/typing");
        const inner = `setInterval(() => fetch(${JSON.stringify(`${site.origin}/open/status`)}, { headers: { authorization: "Bearer ${issued}" } }), 100)`;
        const outer = `globalThis.inner = new Worker(URL.createObjectURL(new Blob([${JSON.stringify(inner)}])))`;
        const { requests } = yield* recording(
          browser,
          page,
          {},
          Effect.gen(function* () {
            yield* page.evaluate(`fetch("/typing/json", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: "${issued}" }) }).then((response) => response.text())`);
            yield* page.evaluate(`void (globalThis.outer = new Worker(URL.createObjectURL(new Blob([${JSON.stringify(outer)}]))))`);
            yield* waitFor("the requests of the inner worker", site.count("status"), ({ requests: count }) => count >= 10);
          }),
        );
        return JSON.stringify(requests);
      }),
    );
    expect(stored).not.toContain(issued);
    expect(stored).toContain("[redacted:known]");
  });

  test("leaves the connection to Chrome open when a body takes its largest form", async () => {
    const seen = await run(
      Effect.gen(function* () {
        const { site, browser, page } = yield* at("/typing");
        const send = (bytes: number) => `fetch("/large/2", { method: "POST", headers: { "content-type": "text/plain" }, body: String.fromCharCode(1).repeat(${bytes}) }).then((response) => response.text()).then(({ length }) => length)`;
        const read = (bytes: number) => `fetch("/large/${bytes}").then((response) => response.text()).then(({ length }) => length)`;
        const { requests } = yield* recording(
          browser,
          page,
          {},
          Effect.andThen(
            Effect.forEach([send(mebibyte), send(3 * mebibyte), read(2 * mebibyte), read(4 * mebibyte), read(8 * mebibyte + 1)], page.evaluate, { discard: true }),
            Effect.sleep(Duration.seconds(1)),
          ),
        );
        return { states: withoutIcon(requests, site.origin).map(({ sent, received }) => [sent.state, received.state]), alive: yield* page.evaluate("1 + 1") };
      }),
    );
    expect(seen).toEqual({
      states: [
        ["complete", "complete"],
        ["unavailable", "complete"],
        ["absent", "cut"],
        ["absent", "unavailable"],
        ["absent", "overLimit"],
      ],
      alive: 2,
    });
  });
});
