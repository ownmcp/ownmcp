import { expect, test } from "bun:test";
import { memoryCustodian } from "@ownmcp.dev/core/redact";
import { Duration, Effect, Exit, Schema } from "effect";
import { attach } from "../cdp.ts";
import { makeMarks, type Observation, record } from "../authoring/recorder.ts";
import { blank, browser, prepared, readsInOneChrome } from "./page-support.ts";

const Answer = Schema.Struct({ result: Schema.Struct({ value: Schema.optionalKey(Schema.Unknown) }) });

const page = `<!doctype html><title>Page</title><script>
  const told = []; const since = () => Math.round(performance.now());
  for (const name of ["online", "offline"]) addEventListener(name, () => told.push([name, since()]));
  const socket = new WebSocket("ws://" + location.host + "/socket");
  let heard = 0; socket.onmessage = () => { heard += 1; }; socket.onclose = ({ code }) => told.push(["socket closed " + code, since()]); socket.onerror = () => told.push(["socket error", since()]);
  const slow = (name) => fetch("/slow").then((reply) => reply.text()).then((text) => told.push([name + " " + text, since()]), (error) => told.push([name + " " + error.message, since()]));
</script>`;

const readsAll = `({ told, heard, socket: socket.readyState, online: navigator.onLine, now: since() })`;

const conditions = (offline: boolean) => ({ offline, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });

readsInOneChrome();

test("an outage that a command makes", async () => {
  const asked: Array<string> = [];
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    idleTimeout: 60,
    fetch: (request, own) => {
      const { pathname } = new URL(request.url);
      asked.push(pathname);
      if (pathname === "/socket") return own.upgrade(request) ? undefined : new Response("no", { status: 400 });
      if (pathname === "/slow") return new Response(new ReadableStream({ async start(out) { out.enqueue("begun"); await Bun.sleep(3_000); try { out.enqueue(" ended"); out.close(); } catch {} } }));
      return new Response(pathname === "/" ? page : "1", { headers: { "content-type": "text/html" } });
    },
    websocket: { open: (socket) => { const sending = setInterval(() => (socket.readyState === 1 ? socket.send("tick") : clearInterval(sending)), 200); }, message: () => undefined },
  });
  const origin = `http://127.0.0.1:${server.port}`;
  const targetId = await Effect.runPromise(blank(browser));
  const other = await Effect.runPromise(blank(browser));
  const seen = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const { id } = yield* attach(browser, targetId);
        const helper = (yield* attach(browser, targetId)).id;
        const beside = (yield* attach(browser, other)).id;
        yield* prepared(browser)(id);
        const named = (call: Effect.Effect<unknown, { readonly _tag: string }>) => Effect.match(call, { onFailure: (failure) => ("detail" in failure ? String(failure.detail) : failure._tag), onSuccess: (value) => (typeof value === "object" && value !== null && "errorText" in value ? String(value.errorText) : "answered") });
        const ask = (expression: string, session = id) => Effect.map(Effect.flatMap(browser.call("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true }, session), Schema.decodeUnknownEffect(Answer)), ({ result }) => result.value);
        yield* browser.call("Page.navigate", { url: `${origin}/` }, id);
        yield* browser.call("Page.navigate", { url: `${origin}/` }, beside);
        yield* Effect.sleep(Duration.seconds(1));
        const requests: Array<Observation> = [];
        const observed: Array<unknown> = [];
        const recorder = yield* record<never>({ generation: browser, target: targetId, navigates: false, typed: [], required: ["accounts"], custodians: Effect.succeed([memoryCustodian("accounts", [])]), marks: makeMarks("s"), sink: { request: (request) => Effect.sync(() => void requests.push(request)), observed: (one) => Effect.sync(() => void observed.push(one)), stopped: Effect.never } });
        const startedAt = Date.now();
        yield* ask(`void slow("running request")`);
        yield* Effect.sleep(Duration.millis(300));
        const before = yield* ask(readsAll);
        const onBrowser = yield* named(browser.call("Network.emulateNetworkConditions", conditions(true)));
        const cut = yield* named(browser.call("Network.emulateNetworkConditions", conditions(true), helper));
        const atOnce = yield* ask("navigator.onLine");
        yield* Effect.sleep(Duration.seconds(1));
        const during = yield* ask(readsAll);
        const fetched = yield* ask(`fetch("/new").then(() => "answered", (error) => error.message)`);
        const socketNew = yield* ask(`new Promise((done) => { const next = new WebSocket("ws://" + location.host + "/socket"); next.onopen = () => done("open"); next.onerror = () => done("error"); })`);
        yield* Effect.sleep(Duration.seconds(3));
        const late = yield* ask(readsAll);
        const otherTab = yield* ask(readsAll, beside);
        const askedNew = asked.includes("/new");
        const back = yield* named(browser.call("Network.emulateNetworkConditions", conditions(false), helper));
        yield* Effect.sleep(Duration.seconds(1));
        const after = yield* ask(readsAll);
        const fetchedAfter = yield* ask(`fetch("/new2").then(() => "answered", (error) => error.message)`);
        const receipt = yield* Effect.match(recorder.end({ startedAt, listeners: [] }), { onFailure: () => "failed" as const, onSuccess: (held) => held });
        yield* browser.call("Network.emulateNetworkConditions", conditions(true), helper);
        const navigated = yield* named(browser.call("Page.navigate", { url: `${origin}/next` }, id));
        const onErrorPage = yield* Effect.exit(ask("navigator.onLine"));
        yield* browser.call("Target.detachFromTarget", { sessionId: helper });
        yield* Effect.sleep(Duration.millis(300));
        const afterDetach = yield* Effect.exit(ask("navigator.onLine"));
        return { before, onBrowser, cut, atOnce, during, fetched, socketNew, late, otherTab, askedNew, back, after, fetchedAfter, receipt, recorded: requests.map((request) => JSON.stringify(request).replaceAll(origin, "").slice(0, 300)), navigated, onErrorPage: Exit.isSuccess(onErrorPage) ? onErrorPage.value : "failed", afterDetach: Exit.isSuccess(afterDetach) ? afterDetach.value : "failed" };
      }),
    ),
  );
  void server.stop(true);
  console.log(`PROBE ${process.platform} outage by command ${JSON.stringify(seen)}`);
  expect(seen.cut).toBe("answered");
}, 60_000);
