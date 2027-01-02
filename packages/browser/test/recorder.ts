import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { memoryCustodian } from "@ownmcp.dev/core/redact";
import { FixtureSite } from "@ownmcp.dev/fixture-site";
import { Duration, Effect, Schema } from "effect";
import { type ActionSeen, type CookieObservation, makeMarks, type MessageObservation, type Observation, type Receipt, record, type RecorderOptions } from "../authoring/recorder.ts";
import type { Generation } from "../supervisor.ts";
import { data, hiddenOpened, opened, printSamplesAtTheEnd, run, signIn, started, waitFor } from "./chrome.ts";
import { mixed } from "./feed.ts";

printSamplesAtTheEnd();

const mebibyte = 1024 * 1024;

type Page = Effect.Success<ReturnType<typeof opened>>;

type Options = Partial<Pick<RecorderOptions<never>, "navigates" | "typed" | "automatic">>;

const recording = <A>(browser: Generation, page: Pick<Page, "targetId">, options: Options, during: Effect.Effect<A, unknown>, action: (seen: A) => Partial<ActionSeen> = () => ({})) =>
  Effect.scoped(
    Effect.gen(function* () {
      const requests: Array<Observation> = [];
      const cookies: Array<CookieObservation> = [];
      const messages: Array<MessageObservation> = [];
      const recorder = yield* record<never>({
        generation: browser,
        target: page.targetId,
        navigates: false,
        typed: [],
        types: true,
        required: ["accounts"],
        custodians: Effect.succeed([memoryCustodian("accounts", [])]),
        marks: makeMarks("s"),
        ...options,
        sink: { request: (request) => Effect.sync(() => void requests.push(request)), cookie: (cookie) => Effect.sync(() => void cookies.push(cookie)), message: (message) => Effect.sync(() => void messages.push(message)), observed: () => Effect.void, stopped: Effect.never },
      });
      const startedAt = Date.now();
      const seen = yield* during;
      return { requests, cookies, messages, receipt: yield* recorder.end({ startedAt, listeners: [], ...action(seen) }), seen };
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

const Targets = Schema.decodeUnknownEffect(Schema.Struct({ targetInfos: Schema.Array(Schema.Struct({ targetId: Schema.String, type: Schema.String, url: Schema.String })) }));

const Root = Schema.decodeUnknownEffect(Schema.Struct({ root: Schema.Struct({ nodeId: Schema.Number }) }));

const Found = Schema.decodeUnknownEffect(Schema.Struct({ nodeId: Schema.Number }));

const Joined = Schema.decodeUnknownEffect(Schema.Struct({ sessionId: Schema.String }));

const serviceIn = (browser: Generation, origin: string) =>
  Effect.gen(function* () {
    const { targetInfos } = yield* Effect.flatMap(browser.call("Target.getTargets"), Targets);
    const targetId = targetInfos.find(({ type, url }) => type === "service_worker" && url.startsWith(origin))?.targetId;
    return (yield* Effect.flatMap(browser.call("Target.attachToTarget", { targetId, flatten: true }), Joined)).sessionId;
  });

const tabsOf = (browser: Generation) => Effect.map(Effect.flatMap(browser.call("Target.getTargets"), Targets), ({ targetInfos }) => targetInfos.filter(({ type }) => type === "page").length);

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

  test("names each cookie that a reply sets, deletes or that Chrome refuses, with its request, and why a request failed", async () => {
    const page = { "content-type": "text/html", "cache-control": "no-store" };
    const answers: Readonly<Record<string, readonly [number, ReadonlyArray<[string, string]>]>> = {
      "/start": [200, [["set-cookie", `li_at=${mixed}; Path=/; HttpOnly; Max-Age=600`], ["set-cookie", "theme=dark; Path=/"]]],
      "/one": [302, [["location", "/two"], ["set-cookie", "step=1; Path=/"]]],
      "/two": [302, [["location", "/ended"], ["set-cookie", "li_at=; Path=/; Max-Age=0"]]],
      "/ended": [200, [["set-cookie", "theme=x; Path=/; Expires=Thu, 01 Jan 1970 00:00:00 GMT"], ["set-cookie", "far=1; Domain=other.example; Path=/"]]],
      "/framed": [200, [["set-cookie", "in_frame=1; Path=/"]]],
    };
    const { requests, cookies, receipt, origin } = await run(
      Effect.gen(function* () {
        const server = yield* Effect.acquireRelease(
          Effect.sync(() =>
            Bun.serve({
              port: 0,
              hostname: "127.0.0.1",
              fetch: ({ url }) => {
                const [status, headers] = answers[new URL(url).pathname] ?? [200, []];
                return new Response("<h1>Shop</h1>", { status, headers: [...Object.entries(page), ...headers] });
              },
            }),
          ),
          (running) => Effect.promise(() => running.stop(true)),
        );
        const { origin } = server.url;
        const browser = yield* started(yield* data);
        const tab = yield* opened(browser, origin);
        const seen = yield* recording(
          browser,
          tab,
          {},
          tab.evaluate(`(async () => {
            await (await fetch("/start")).text();
            await (await fetch("/one")).text();
            await new Promise((resolve) => document.body.append(Object.assign(document.createElement("iframe"), { src: "/framed", onload: resolve })));
            await fetch("http://127.0.0.1:1/").catch(() => {});
          })()`),
        );
        return { ...seen, origin };
      }),
    );
    const pathOf = (reference: number | undefined) => requests.find((request) => request.reference === reference)?.address?.replace(origin, "");
    expect(receipt.closed).toBe("ended");
    expect(cookies.map(({ request, by, change, name, reasons }): unknown => [pathOf(request), by, change, name, reasons])).toEqual([
      ["/start", "reply", "set", "li_at", []],
      ["/start", "reply", "set", "theme", []],
      ["/one", "reply", "set", "step", []],
      ["/two", "reply", "deleted", "li_at", []],
      ["/ended", "reply", "deleted", "theme", []],
      ["/ended", "browser", "refused", "far", ["InvalidDomain"]],
      [undefined, "reply", "set", "in_frame", []],
    ]);
    expect(withoutIcon(requests, origin).map(({ address, redirectedFrom, failed, kind }): unknown => [address?.replace(origin, ""), pathOf(redirectedFrom), failed, kind])).toEqual([
      ["/start", undefined, undefined, "Fetch"],
      ["/one", undefined, undefined, "Fetch"],
      ["/two", "/one", undefined, "Fetch"],
      ["/ended", "/two", undefined, "Fetch"],
      ["http://127.0.0.1:1/", undefined, { error: "net::ERR_UNSAFE_PORT" }, "Fetch"],
    ]);
    for (const { at, until = 0 } of requests) expect([until >= at, until - at < 30_000]).toEqual([true, true]);
    expect(JSON.stringify([requests, cookies])).not.toContain(mixed);
  });

  test("tells a session that a reply ended from one that a script, another program or the server ended", async () => {
    const page = { "content-type": "text/html", "cache-control": "no-store" };
    const session = (more = "; HttpOnly") => `li_at=${mixed}; Path=/; Max-Age=600${more}`;
    const answers: Readonly<Record<string, readonly [number, Readonly<Record<string, string>>]>> = {
      "/start": [200, { "set-cookie": session() }],
      "/open": [200, { "set-cookie": session("") }],
      "/out": [200, { "set-cookie": "li_at=; Path=/; Max-Age=0" }],
      "/cleared": [200, { "clear-site-data": '"cookies"' }],
      "/feed": [302, { location: "/checkpoint" }],
    };
    const endings = await run(
      Effect.gen(function* () {
        const server = yield* Effect.acquireRelease(
          Effect.sync(() =>
            Bun.serve({
              port: 0,
              hostname: "127.0.0.1",
              fetch: ({ url }) => {
                const [status, headers] = answers[new URL(url).pathname] ?? [200, {}];
                return new Response("<h1>Shop</h1>", { status, headers: { ...page, ...headers } });
              },
            }),
          ),
          (running) => Effect.promise(() => running.stop(true)),
        );
        const { origin } = server.url;
        const browser = yield* started(yield* data);
        const tab = yield* opened(browser, origin);
        const asks = (path: string) => tab.evaluate(`fetch("${path}").then((response) => response.text())`);
        const ended = (start: string, ending: Effect.Effect<unknown, unknown>) =>
          Effect.gen(function* () {
            yield* asks(start);
            const { requests, cookies, receipt } = yield* recording(browser, tab, {}, Effect.andThen(asks("/feed"), ending));
            const pathOf = (reference: number | undefined) => requests.find((request) => request.reference === reference)?.address?.replace(origin, "");
            const shown = withoutIcon(requests, origin).map(({ address, status, cookies: sent }): unknown => [address?.replace(origin, ""), status, sent]);
            return { closed: receipt.closed, compared: receipt.cookies, shown, cookies: cookies.map(({ request, by, change, name, httpOnly }): unknown => [pathOf(request), by, change, name, httpOnly]), isClean: !JSON.stringify([requests, cookies]).includes(mixed) };
          });
        return {
          reply: yield* ended("/start", asks("/out")),
          cleared: yield* ended("/start", asks("/cleared")),
          script: yield* ended("/open", tab.evaluate(`document.cookie = "li_at=; Path=/; Max-Age=0"`)),
          program: yield* ended("/start", browser.call("Storage.clearCookies")),
          server: yield* ended("/start", Effect.void),
        };
      }),
    );
    const feed = [["/feed", 302, ["li_at"]], ["/checkpoint", 200, ["li_at"]]];
    const whole = { closed: "ended", compared: "compared", isClean: true };
    expect<unknown>(endings).toEqual({
      reply: { ...whole, shown: [...feed, ["/out", 200, ["li_at"]]], cookies: [["/out", "reply", "deleted", "li_at", false]] },
      cleared: { ...whole, shown: [...feed, ["/cleared", 200, ["li_at"]]], cookies: [["/cleared", "reply", "deleted", "li_at", true]] },
      script: { ...whole, shown: feed, cookies: [[undefined, "unheard", "deleted", "li_at", false]] },
      program: { ...whole, shown: feed, cookies: [[undefined, "unheard", "deleted", "li_at", true]] },
      server: { ...whole, shown: feed, cookies: [] },
    });
  });

  test("masks a cookie that no request carries, and reads the end of a cookie as Chrome does", async () => {
    const member = ["48392", "01748"].join("");
    const cookies: Readonly<Record<string, string>> = { "/zero": `zero=${member}; Path=/; Expires=0`, "/late": `late=1; Path=/; Expires=${new Date(Date.now() - 1_800_000).toUTCString()}` };
    const seen = await run(
      Effect.gen(function* () {
        const server = yield* Effect.acquireRelease(
          Effect.sync(() =>
            Bun.serve({
              port: 0,
              hostname: "127.0.0.1",
              fetch: ({ url }) => {
                const { pathname } = new URL(url);
                const cookie = cookies[pathname];
                const headers = { "cache-control": "no-store", ...(cookie === undefined ? {} : { "set-cookie": cookie }), ...(pathname === "/late" ? { date: new Date(Date.now() - 3_600_000).toUTCString() } : {}) };
                return pathname === "/api/name" ? Response.json({ name: member, shown: "kept" }, { headers }) : new Response("<h1>Shop</h1>", { headers: { ...headers, "content-type": "text/html" } });
              },
            }),
          ),
          (running) => Effect.promise(() => running.stop(true)),
        );
        const { origin } = server.url;
        const browser = yield* started(yield* data);
        const tab = yield* opened(browser, origin);
        yield* tab.evaluate(`location.href = "/app/start"`);
        yield* tab.until(`location.pathname === "/app/start" && document.readyState === "complete"`);
        const during = (script: string) => Effect.map(recording(browser, tab, {}, Effect.andThen(tab.evaluate(`(async () => { ${script} })()`), Effect.sleep(Duration.millis(600)))), ({ requests, cookies: changes, receipt }) => ({ text: JSON.stringify([requests, receipt, changes]), changes: changes.map(({ by, change, name, expires, at }): unknown => [by, change, name, expires === undefined ? undefined : Math.round((expires - at) / 60_000)]) }));
        return {
          script: yield* during(`const { name } = await (await fetch("/api/name")).json(); document.cookie = "sid=" + name; await (await fetch("/api/users/" + name)).text();`),
          zero: yield* during(`await (await fetch("/zero")).text();`),
          late: yield* during(`await (await fetch("/late")).text();`),
          longer: yield* during(`document.cookie = "zero=${member}; Path=/; Max-Age=3600";`),
        };
      }),
    );
    expect(Object.values(seen).map(({ text }) => text.includes(member))).toEqual([false, false, false, false]);
    expect(seen.script.text).toContain("kept");
    expect(Object.values(seen).map(({ changes }) => changes)).toEqual([[["unheard", "set", "sid", undefined]], [["reply", "set", "zero", undefined]], [["reply", "set", "late", 30]], [["unheard", "set", "zero", 60]]]);
  });

  test("names the last closed window as the cause when a cookie without an expiry goes with it", async () => {
    const seen = await run(
      Effect.gen(function* () {
        const site = yield* FixtureSite;
        const browser = yield* started(yield* data);
        const window = yield* opened(browser, site.origin);
        const tab = yield* hiddenOpened(browser, site.origin);
        yield* tab.evaluate(`document.cookie = "short=1; Path=/"; document.cookie = "dated=1; Path=/; Max-Age=600"`);
        const pages = Effect.map(Effect.flatMap(browser.call("Target.getTargets"), Targets), ({ targetInfos }) => targetInfos.filter(({ type, targetId }) => type === "page" && targetId !== tab.targetId));
        const closes = (isLast: boolean) => Effect.flatMap(pages, Effect.forEach(({ targetId }) => (isLast === (targetId === window.targetId) ? browser.call("Target.closeTarget", { targetId }) : Effect.void), { discard: true }));
        yield* closes(false);
        const { cookies, receipt } = yield* recording(browser, tab, {}, Effect.andThen(closes(true), Effect.sleep(Duration.seconds(1))));
        return { compared: receipt.cookies, cookies: cookies.map(({ by, change, name, reasons }): unknown => [by, change, name, reasons]), left: yield* tab.evaluate("document.cookie") };
      }),
    );
    const keepsCookies = process.platform === "darwin";
    expect(seen).toEqual({ compared: "compared", cookies: keepsCookies ? [] : [["browser", "deleted", "short", ["LastWindowClosed"]]], left: keepsCookies ? "short=1; dated=1" : "dated=1" });
  });

  test("keeps a large reply, a stream that still runs and the messages of a WebSocket, without a credential", async () => {
    const large = (size: number) => JSON.stringify({ items: Array.from({ length: size / 32 }, (_, index) => `item ${index} "é" of the shop`), access_token: mixed });
    const told = [`data: {"n":1}\n\n`, `data: {"access_token":"${mixed}"}\n\n`, "data: half"];
    const bodies = { "/plain": large(5 * mebibyte), "/packed": large(4 * mebibyte) };
    const answer = (path: string) => {
      const type = { "content-type": "application/json", "cache-control": "no-store" };
      if (path === "/plain") return new Response(bodies[path], { headers: type });
      if (path === "/packed") return new Response(Bun.gzipSync(bodies[path]), { headers: { ...type, "content-encoding": "gzip" } });
      if (path !== "/events") return new Response("<h1>Shop</h1>", { headers: { "content-type": "text/html" } });
      const stream = new ReadableStream({
        start: async (out) => {
          for (const part of told) {
            out.enqueue(new TextEncoder().encode(part));
            await Bun.sleep(50);
          }
        },
      });
      return new Response(stream, { headers: { "content-type": "text/event-stream" } });
    };
    const { requests, messages, receipt, origin } = await run(
      Effect.gen(function* () {
        const server = yield* Effect.acquireRelease(
          Effect.sync(() =>
            Bun.serve({
              port: 0,
              hostname: "127.0.0.1",
              idleTimeout: 60,
              websocket: { message: (socket, message) => void socket.send(typeof message === "string" ? JSON.stringify({ said: message, access_token: mixed }) : message) },
              fetch: (request, running) => (running.upgrade(request) ? undefined : answer(new URL(request.url).pathname)),
            }),
          ),
          (running) => Effect.promise(() => running.stop(true)),
        );
        const { origin } = server.url;
        const browser = yield* started(yield* data);
        const tab = yield* opened(browser, origin);
        const seen = yield* recording(
          browser,
          tab,
          {},
          tab.evaluate(`(async () => {
            await (await fetch("/plain")).text();
            await (await fetch("/packed")).text();
            const reader = (await fetch("/events")).body.getReader();
            for (let text = ""; !text.includes("half");) text += new TextDecoder().decode((await reader.read()).value);
            const socket = globalThis.socket = new WebSocket("/live?room=7");
            socket.binaryType = "arraybuffer";
            const next = () => new Promise((resolve) => { socket.onmessage = resolve; });
            await new Promise((resolve) => { socket.onopen = resolve; });
            for (const message of ["hello", new Uint8Array([1, 255])]) { const answered = next(); socket.send(message); await answered; }
          })()`),
        );
        return { ...seen, origin };
      }),
    );
    expect(receipt.closed).toBe("ended");
    const shown = withoutIcon(requests, origin).map(({ address, kind, status, received }): ReadonlyArray<unknown> => [address?.replace(/^\w+:\/\/[^/]+/u, ""), kind, status, received.state]);
    expect(shown).toEqual([["/plain", "Fetch", 200, "complete"], ["/packed", "Fetch", 200, "complete"], ["/events", "Fetch", 200, "cut"], ["/live?room=7", "WebSocket", 101, "absent"]]);
    const [plain, packed, events, socket] = withoutIcon(requests, origin);
    for (const [request, body] of [[plain, bodies["/plain"]], [packed, bodies["/packed"]]] as const) {
      const kept = JSON.parse(request !== undefined && "text" in request.received ? request.received.text : "{}");
      expect(kept.items).toEqual(JSON.parse(body).items);
    }
    expect(events !== undefined && "text" in events.received && events.received.text.split("\n\n").length).toBe(3);
    expect(messages.map(({ socket: of, sent, received }): unknown => [of === socket?.reference, sent?.state, received?.state])).toEqual([[true, "complete", undefined], [true, undefined, "complete"], [true, "unsupported", undefined], [true, undefined, "unsupported"]]);
    expect(messages[1]).toMatchObject({ received: { text: expect.stringContaining(`{"said":"hello","access_token":"[`) } });
    expect(JSON.stringify([requests, messages]).includes(mixed)).toBe(false);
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
    expect(paths.toSorted()).toEqual(["/typing/form", "/typing/json", "/typing/path/[typed:1]", "/typing/query?lang=en&q=[typed:1]"]);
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

  test.each([
    ["whole while the page stays", `fetch("/typing/json", { method: "POST", body: new FormData(document.querySelector("form")) }).then((response) => response.text())`, "/typing", "ended", { state: "complete", fields: [{ note: "hello there" }, { doc: { filename: "list.txt", type: "text/plain", size: 200_000 } }] }],
    ["as names when the form leaves the page", `void setTimeout(() => document.querySelector("form").submit(), 0)`, "/typing/json", "lost", { state: "outline", fields: [{ note: expect.stringMatching(/^\[value:/u) }, { doc: expect.objectContaining({ filename: expect.stringMatching(/^\[value:/u) }) }] }],
  ] as const)("keeps the text fields of a form beside a file from the disk, %s", async (_, sends, ends, closed, expected) => {
    const seen = await run(
      Effect.gen(function* () {
        const { browser, page } = yield* at("/typing");
        yield* page.evaluate(`document.body.innerHTML = '<form method="post" enctype="multipart/form-data" action="/typing/json"><input name="note" value="hello there"><input type="file" name="doc"></form>'; 1`);
        const file = path.join(browser.directory, "list.txt");
        writeFileSync(file, "plain words\n".repeat(20_000).slice(0, 200_000));
        const { root } = yield* Effect.flatMap(browser.call("DOM.getDocument", {}, page.sessionId), Root);
        const { nodeId } = yield* Effect.flatMap(browser.call("DOM.querySelector", { nodeId: root.nodeId, selector: "[type=file]" }, page.sessionId), Found);
        yield* browser.call("DOM.setFileInputFiles", { nodeId, files: [file] }, page.sessionId);
        const { requests, receipt } = yield* recording(browser, page, {}, Effect.andThen(page.evaluate(sends), page.until(`location.pathname === ${JSON.stringify(ends)} && document.readyState === "complete"`)));
        return { closed: receipt.closed, sent: requests.find(({ sent }) => "text" in sent)?.sent };
      }),
    );
    expect({ closed: seen.closed, state: seen.sent?.state, fields: JSON.parse(seen.sent !== undefined && "text" in seen.sent ? seen.sent.text : "null") as unknown }).toEqual({ closed, ...expected });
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

  test("ends with the document when a click leaves it, and keeps the names of its last requests without an address", async () => {
    const { receipt, requests, origin } = await run(
      Effect.gen(function* () {
        const { site, browser, page } = yield* at("/typing");
        const saves = `fetch("/typing/json?draft=first-draft", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: "a first draft", tags: [1, null] }) }).then((response) => response.text())`;
        const seen = yield* recording(browser, page, {}, Effect.andThen(page.evaluate(`${saves}.then(() => void (location.href = "/home"))`), page.until(`location.pathname === "/home" && document.readyState === "complete"`)));
        return { ...seen, origin: site.origin };
      }),
    );
    const shown = (text: unknown) => String(text).replaceAll(/\[value:[a-z]+:\d+\]/gu, "[#]").replaceAll(/\[path:\d+\]/gu, "[part]");
    const [saved, left] = withoutIcon(requests, origin);
    expect([receipt.closed, receipt.unheard, candidatesOf(receipt).map(({ path }) => path)]).toEqual(["lost", 1, [undefined, undefined]]);
    expect([saved?.method, saved?.status, shown(saved?.address), saved !== undefined && "text" in saved.sent && shown(saved.sent.text)]).toEqual(["POST", 200, `${origin}/[part]/[part]?draft=[#]`, '{"text":"[#]","tags":["[value:short]",null]}']);
    expect([left?.method, shown(left?.address)]).toEqual(["GET", `${origin}/[part]`]);
    expect(JSON.stringify(requests)).not.toMatch(/first|typing|home/u);
  });

  test.each([
    ["the person closes the tab", "Target.closeTarget"],
    ["Chrome crashes", "Browser.crash"],
  ] as const)("keeps the names, the times and the reason when %s", async (_, method) => {
    const { requests, receipt, origin } = await run(
      Effect.gen(function* () {
        const { site, browser, page } = yield* at("/typing");
        const saves = `fetch("/typing/json", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: "a first draft" }) }).then((response) => response.text())`;
        const ends = Effect.andThen(Effect.forkDetach(Effect.ignore(browser.call(method, { targetId: page.targetId }))), Effect.sleep(Duration.seconds(1)));
        return { ...(yield* recording(browser, page, {}, Effect.andThen(page.evaluate(saves), ends))), origin: site.origin };
      }),
    );
    const [saved] = withoutIcon(requests, origin);
    expect<ReadonlyArray<unknown>>([receipt.closed, receipt.cookies, receipt.unheard > 0, saved?.method, saved?.status, (saved?.at ?? 0) > 0]).toEqual(["lost", "unread", true, "POST", 200, true]);
    expect(saved !== undefined && "text" in saved.sent && Object.keys(JSON.parse(saved.sent.text))).toEqual(["text"]);
    expect(JSON.stringify(requests)).not.toContain("first draft");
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

  const issues = (issued: string) => `fetch("/typing/json", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: "${issued}" }) }).then((response) => response.text())`;
  const uses = (issued: string, more = "") => `fetch("/open/status", { ${more} headers: { authorization: "Bearer ${issued}" } })`;
  const framed = `new Promise((resolve) => { const frame = Object.assign(document.createElement("iframe"), { src: "FAR/obeying", onload: () => resolve(1) }); document.body.append(frame); })`;
  const moves = `new Promise((resolve) => void Object.assign(document.querySelector("iframe"), { onload: () => resolve(1), src: "FAR/home" }))`;
  const sharing = `const text = "onconnect = ({ ports: [port] }) => { port.onmessage = ({ data: [address, bearer] }) => fetch(address, { headers: { authorization: 'Bearer ' + bearer } }); };"; globalThis.shared = new SharedWorker(URL.createObjectURL(new Blob([text], { type: "text/javascript" }))); shared.port.start();`;
  const asksShared = (issued: string) => `shared.port.postMessage(["SITE/open/status", "${issued}"])`;
  const works = `const text = "onmessage = ({ data: [address, bearer] }) => { fetch(address, { headers: { authorization: 'Bearer ' + bearer } }).finally(() => self.close()); };"; globalThis.own = new Worker(URL.createObjectURL(new Blob([text], { type: "text/javascript" })));`;
  const asksOwn = (issued: string) => `own.postMessage(["SITE/open/status", "${issued}"])`;
  const link = (attributes: string) => `document.body.append(Object.assign(document.createElement("a"), { href: "/home", textContent: "x", style: "position:fixed;inset:0;z-index:9", ${attributes} }))`;
  const ctrl = { button: "left", buttons: 1, modifiers: process.platform === "darwin" ? 4 : 2 };

  const registers = `navigator.serviceWorker.register("/sw.js", { scope: "/" }).then(() => navigator.serviceWorker.ready).then(() => 1)`;

  interface Way {
    readonly before?: string;
    readonly expression?: string;
    readonly click?: object;
    readonly closes?: boolean;
    readonly inService?: boolean;
    readonly opens?: boolean;
    readonly uses?: number;
    readonly unheard: number;
  }

  const ways: ReadonlyArray<readonly [string, Way]> = [
    ["the page uses it as it leaves", { expression: `addEventListener("pagehide", () => void ${uses(mixed, "keepalive: true,")}); location.href = "/home"`, uses: 1, unheard: 1 }],
    ["the page uses it as it leaves for another site", { expression: `document.addEventListener("visibilitychange", () => void ${uses(mixed, "keepalive: true,")}); location.href = "FAR/home"`, uses: 1, unheard: 1 }],
    ["a frame of another site goes to another document", { before: framed, expression: moves, unheard: 1 }],
    ["a frame of another site is busy when the recording begins and goes to another document", { before: `${framed}.then(() => void document.querySelector("iframe").contentWindow.postMessage({ ask: "/home", busy: 1000 }, "*"))`, expression: moves, unheard: 1 }],
    ["a frame of another site is removed", { before: framed, expression: `document.querySelector("iframe").remove()`, unheard: 1 }],
    ["a new frame of another site loads", { expression: framed, unheard: 0 }],
    ["the tab closes", { closes: true, unheard: 1 }],
    ["a form opens a tab with it", { opens: true, expression: `const form = Object.assign(document.createElement("form"), { method: "post", target: "_blank", action: "/open/status" }); document.body.append(form); form.submit()`, unheard: 1 }],
    ["an empty tab uses it at once", { opens: true, expression: `const tab = window.open("about:blank"); void tab.fetch("SITE/open/status", { headers: { authorization: "Bearer ${mixed}" } })`, uses: 1, unheard: 1 }],
    ["a tab opens and closes at once", { expression: `window.open("").close()`, unheard: 1 }],
    ["a script opens a tab without a word to its opener", { opens: true, expression: `void window.open("/home", "_blank", "noopener")`, unheard: 1 }],
    ["a link opens a tab without a word to its opener", { before: link(`target: "_blank", rel: "noopener"`), click: { button: "left", buttons: 1 }, unheard: 1 }],
    ["a click with Ctrl opens a tab", { before: link(""), click: ctrl, unheard: 1 }],
    ["a click with Shift opens a window", { before: link(""), click: { button: "left", buttons: 1, modifiers: 8 }, unheard: 1 }],
    ["the middle button opens a tab", { before: link(""), click: { button: "middle", buttons: 4 }, unheard: 1 }],
    ["Chrome blocks a tab", { expression: `void setTimeout(() => window.open("/home"), 0)`, unheard: 1 }],
    ["a shared worker that ran before uses it", { before: sharing, expression: asksShared(mixed), uses: 1, unheard: 0 }],
    ["a new shared worker uses it", { expression: `${sharing} ${asksShared(mixed)}`, uses: 1, unheard: 1 }],
    ["a worker that ran before uses it and ends", { before: works, expression: asksOwn(mixed), uses: 1, unheard: 1 }],
    ["a new worker uses it and ends", { expression: `${works} ${asksOwn(mixed)}`, uses: 1, unheard: 0 }],
    ["a service worker that ran before uses it", { before: registers, inService: true, uses: 1, unheard: 0 }],
    ["a new service worker uses it", { expression: registers, inService: true, uses: 1, unheard: 0 }],
  ];

  test.each(ways)("holds no credential that an answer issued when %s", async (_, { before, expression, click, closes = false, inService = false, opens = click !== undefined, uses: count = 0, unheard }) => {
    const { requests, receipt } = await run(
      Effect.gen(function* () {
        const { site, browser, page } = yield* at("/typing");
        const placed = (text: string) => text.replaceAll("SITE", site.origin).replaceAll("FAR", site.origin.replace("127.0.0.1", "localhost"));
        if (before !== undefined) yield* page.evaluate(placed(before));
        const earlier = yield* tabsOf(browser);
        return yield* recording(
          browser,
          page,
          {},
          Effect.gen(function* () {
            yield* page.evaluate(issues(mixed));
            if (expression !== undefined) yield* browser.call("Runtime.evaluate", { expression: placed(expression), userGesture: true, awaitPromise: true }, page.sessionId);
            if (click !== undefined) {
              yield* page.evaluate(`for (const name of ["click", "auxclick"]) addEventListener(name, () => void (globalThis.isClicked = true), true)`);
              while ((yield* page.evaluate("globalThis.isClicked === true")) !== true) for (const type of ["mousePressed", "mouseReleased"]) yield* browser.call("Input.dispatchMouseEvent", { type, x: 50, y: 50, clickCount: 1, ...click }, page.sessionId);
            }
            if (opens) yield* waitFor("the opened tab", tabsOf(browser), (tabs) => tabs > earlier, Duration.seconds(10));
            if (inService) yield* browser.call("Runtime.evaluate", { expression: `void ${uses(mixed)}` }, yield* serviceIn(browser, site.origin));
            if (closes) yield* browser.call("Target.closeTarget", { targetId: page.targetId });
            yield* waitFor("the use of the credential", site.count("status"), ({ requests: used }) => used >= count, Duration.seconds(10));
            yield* Effect.sleep(Duration.millis(400));
          }),
        );
      }),
    );
    if (count > 0 || unheard > 0) expect(JSON.stringify(requests)).not.toContain(mixed);
    expect([receipt.closed, receipt.unheard, requests.some(({ received }) => received.state === "complete")]).toEqual([unheard === 0 ? "ended" : "lost", unheard, unheard === 0]);
  });

  test("masks what an answer issues when Chrome shows its use neither in an address nor in a text", async () => {
    const issued = ["blob", "form", "bytes", "basic", "file", "frame", "far", "words"].map((name) => [name, "harbor", "seven", "orchid"].join("-"));
    const [blob, form, bytes, basic, file, frame, far, words] = issued;
    const sends = (name: string, action: string, value: string | undefined) =>
      `new Promise((resolve) => { document.body.insertAdjacentHTML("beforeend", '<iframe name="${name}"></iframe><form method="post" enctype="multipart/form-data" target="${name}" action="${action}"><input name="token" value="${value}"><input type="file" name="file"></form>'); document.querySelector("iframe[name=${name}]").onload = () => resolve(1); const form = document.querySelector("form[target=${name}]"); const chosen = new DataTransfer(); chosen.items.add(new File(["a"], "a.txt")); form.elements[1].files = chosen.files; form.submit(); })`;
    const { stored, receipt } = await run(
      Effect.gen(function* () {
        const { site, browser, page } = yield* at("/typing");
        const { requests, receipt: end } = yield* recording(
          browser,
          page,
          {},
          Effect.gen(function* () {
            for (const one of issued) yield* page.evaluate(issues(one));
            yield* page.evaluate(`navigator.sendBeacon("/open/status", new Blob([JSON.stringify({ token: "${blob}" })]))`);
            yield* page.evaluate(`{ const form = new FormData(); form.set("token", "${form}"); form.set("file", new File([new Uint8Array([255, 216, 255])], "a.jpg")); void fetch("/open/status", { method: "POST", body: form }); }`);
            yield* page.evaluate(`new Promise((resolve, reject) => { const socket = new WebSocket("${site.transportOrigin.replace("http", "ws")}/gateway"); socket.onerror = reject; socket.onopen = () => { socket.send(new TextEncoder().encode(JSON.stringify({ token: "${bytes}" }))); resolve(1); }; })`);
            yield* page.evaluate(`void fetch("/open/status", { headers: { authorization: "Basic " + btoa("me:${basic}") } })`);
            yield* page.evaluate(`Object.assign(document.createElement("a"), { href: "/open/status?access_token=${file}", download: "" }).click()`);
            yield* page.evaluate(sends("near", "/open/status", frame));
            yield* page.evaluate(sends("far", `${site.origin.replace("127.0.0.1", "localhost")}/open/status`, far));
            yield* page.evaluate(sends("words", "/controls/sent", words).replace('<input type="file" name="file">', "").replace(/const chosen.*?chosen\.files; /u, "").replace('enctype="multipart/form-data" ', ""));
            yield* waitFor("the uses of the credentials", site.count("status"), ({ requests: used }) => used >= 2, Duration.seconds(10));
            yield* Effect.sleep(Duration.millis(400));
          }),
        );
        return { stored: JSON.stringify(requests), receipt: end };
      }),
    );
    expect([receipt.closed, receipt.unheard]).toEqual(["ended", 0]);
    expect(issued.filter((one) => stored.includes(one))).toEqual([]);
  });

  test("keeps what a page brings that a navigation opens from a page with a worker, and hears a new worker with the same address", async () => {
    const token = ["amber", "birch", "kelp"].join("-");
    const { requests, receipt } = await run(
      Effect.gen(function* () {
        const { browser, page } = yield* at("/typing");
        const address = `data:text/javascript,onmessage=({data:[address,bearer]})=>fetch(address,{headers:{authorization:"Bearer "+bearer}}).finally(()=>postMessage(1));postMessage(0)`;
        const works = `new Promise((resolve) => { globalThis.own = new Worker(${JSON.stringify(address)}); own.onmessage = () => resolve(1); })`;
        yield* page.evaluate(works);
        return yield* recording(
          browser,
          page,
          { navigates: true },
          Effect.gen(function* () {
            yield* page.evaluate(`location.href = "/home"`);
            yield* page.until(`location.pathname === "/home" && document.readyState === "complete"`);
            yield* page.evaluate(issues(token));
            yield* page.evaluate(works);
            yield* page.evaluate(`new Promise((resolve) => { own.onmessage = () => resolve(1); own.postMessage([location.origin + "/open/status", "${token}"]); })`);
          }),
        );
      }),
    );
    expect([receipt.closed, receipt.unheard]).toEqual(["ended", 0]);
    expect(JSON.stringify(requests)).not.toContain(token);
    expect(JSON.stringify(requests)).toContain("[redacted:known");
  });

  test("holds nothing beside a page that Chrome rendered before anybody attached to its tab", async () => {
    const receipt = await run(
      Effect.gen(function* () {
        const site = yield* FixtureSite;
        const browser = yield* started(yield* data);
        const { targetId } = yield* Effect.flatMap(browser.call("Target.createTarget", { url: `${site.origin}/prerender` }), Schema.decodeUnknownEffect(Schema.Struct({ targetId: Schema.String })));
        yield* waitFor("the page of the rule", site.count("page"), ({ requests: served }) => served >= 2, Duration.seconds(10));
        yield* Effect.sleep(Duration.millis(400));
        return (yield* recording(browser, { targetId }, {}, Effect.void)).receipt;
      }),
    );
    expect([receipt.closed, receipt.unheard]).toEqual(["lost", 1]);
  });

  test("masks what an answer issues when the document that a navigation opens uses it, and holds nothing of the page before", async () => {
    const { requests, receipt, origin } = await run(
      Effect.gen(function* () {
        const { site, browser, page } = yield* at("/typing");
        const { requests: taken, receipt: end } = yield* recording(
          browser,
          page,
          { navigates: true },
          Effect.gen(function* () {
            yield* page.evaluate(`fetch("/open/status").then((response) => response.text())`);
            yield* page.evaluate(`location.href = "/home"`);
            yield* page.until(`location.pathname === "/home" && document.readyState === "complete"`);
            yield* page.evaluate(issues(mixed));
            yield* page.evaluate(`${uses(mixed)}.then((response) => response.text())`);
          }),
        );
        return { requests: taken, receipt: end, origin: site.origin };
      }),
    );
    expect([receipt.closed, receipt.unheard]).toEqual(["ended", 0]);
    expect(pathsOf(requests, origin)).toEqual([undefined, "/home", "/typing/json", "/open/status"]);
    expect(JSON.stringify(requests)).not.toContain(mixed);
    expect(JSON.stringify(requests)).toContain("[redacted:known]");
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
          if (round % 3 === 0) yield* Effect.scoped(Effect.andThen(record<never>({ generation: browser, target: page.targetId, navigates: false, typed: [], required: [], custodians: Effect.succeed([]), marks: makeMarks("s"), sink: { request: () => Effect.void, cookie: () => Effect.void, message: () => Effect.void, observed: () => Effect.void, stopped: Effect.never } }), pause(round)));
          else yield* recording(browser, page, {}, pause(round));
        }
        yield* page.evaluate(`clearInterval(more); new Promise((resolve) => { const since = Date.now(); const look = setInterval(() => { if (left.size > 0 && Date.now() - since < 10_000) return; clearInterval(look); resolve(); }, 50); })`);
        return yield* page.evaluate(`[count > 10, left.size]`);
      }),
    );
    expect(left).toEqual([true, 0]);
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

  const obeys = (makes: string) => `new Promise((resolve) => { ${makes} })`;

  test.each([
    ["a worker of the page", obeys(`globalThis.busied = new Worker(URL.createObjectURL(new Blob(['onmessage = ({ data: { ask, bearer, busy } }) => { fetch(ask, { headers: { authorization: "Bearer " + bearer } }); const until = performance.now() + busy; while (performance.now() < until); }; postMessage(0)']))); busied.onmessage = () => resolve(1);`)],
    ["a frame of another site", obeys(`const frame = document.createElement("iframe"); frame.src = "OTHER/obeying"; frame.onload = () => { globalThis.busied = { postMessage: (message) => frame.contentWindow.postMessage(message, "*") }; resolve(1); }; document.body.append(frame);`)],
  ])("holds no answer whose credential only %s uses that then answers nothing for 12 s, and says that it missed something", async (_, starts) => {
    const issued = mixed;
    const { stored, receipt } = await run(
      Effect.gen(function* () {
        const { site, browser, page } = yield* at("/typing");
        const other = site.origin.replace("127.0.0.1", "localhost");
        yield* page.evaluate(starts.replace("OTHER", other));
        const { requests, receipt: end } = yield* recording(
          browser,
          page,
          {},
          Effect.gen(function* () {
            yield* page.evaluate(`fetch("/typing/json", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: "${issued}" }) }).then((response) => response.text())`);
            yield* page.evaluate(`busied.postMessage(${JSON.stringify({ ask: `${starts.includes("OTHER") ? other : site.origin}/open/status`, bearer: issued, busy: 12_000 })})`);
            yield* Effect.sleep(Duration.millis(200));
          }),
        );
        return { stored: JSON.stringify(requests), receipt: end };
      }),
    );
    expect(stored).not.toContain(issued);
    expect(receipt).toMatchObject({ closed: "lost", unheard: 1, hops: 1 });
  }, 60_000);

  test("leaves the connection to Chrome open when a body takes its largest form", async () => {
    const seen = await run(
      Effect.gen(function* () {
        const { site, browser, page } = yield* at("/typing");
        const send = (bytes: number) => `fetch("/large/2", { method: "POST", headers: { "content-type": "text/plain" }, body: String.fromCharCode(1).repeat(${bytes}) }).then((response) => response.text()).then(({ length }) => length)`;
        const read = (bytes: number) => `fetch("/large/${bytes}").then((response) => response.text()).then(({ length }) => length)`;
        const states = (bodies: ReadonlyArray<string>) =>
          Effect.map(recording(browser, page, {}, Effect.andThen(Effect.forEach(bodies, page.evaluate, { discard: true }), Effect.sleep(Duration.seconds(1)))), ({ requests, receipt }) => [receipt.closed, ...withoutIcon(requests, site.origin).map(({ sent, received }) => [sent.state, received.state])]);
        return { read: yield* states([send(mebibyte), read(2 * mebibyte), read(4 * mebibyte), read(8 * mebibyte + 1)]), unread: yield* states([send(3 * mebibyte)]), alive: yield* page.evaluate("1 + 1") };
      }),
    );
    expect(seen).toEqual({
      read: ["ended", ["complete", "complete"], ["absent", "complete"], ["absent", expect.stringMatching(/^(?:complete|unavailable)$/u)], ["absent", "overLimit"]],
      unread: ["lost", ["overLimit", "outline"]],
      alive: 2,
    });
  });
});
