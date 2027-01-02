import { describe, expect, test } from "bun:test";
import { createServer } from "node:http";
import { Duration, Effect, Fiber, PubSub, Schema } from "effect";
import { attach } from "../cdp.ts";
import { blank, browser, prepared, readerAt, readsInOneChrome, textIn, visitTo, whole } from "./page-support.ts";

const say = (name: string, value: unknown) => console.log(`PROBE ${process.platform} ${name} ${JSON.stringify(value)}`);

const Answer = Schema.Struct({ result: Schema.Struct({ value: Schema.optionalKey(Schema.Unknown) }) });

const isPaused = Schema.is(Schema.Struct({ requestId: Schema.String, request: Schema.Struct({ url: Schema.String }) }));

const site = (page: (path: string) => { readonly body: string } | { readonly to: string }) =>
  Effect.acquireRelease(
    Effect.promise(async () => {
      const asked: Array<string> = [];
      const server = createServer((incoming, outgoing) => {
        const path = new URL(incoming.url ?? "/", "http://site.invalid").pathname;
        asked.push(path);
        const answer = page(path);
        if ("to" in answer) return void outgoing.writeHead(302, { location: answer.to }).end();
        outgoing.writeHead(200, { "content-type": "text/html" }).end(`<!doctype html><meta charset="utf-8">${answer.body}`);
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const address = server.address();
      return { origin: `http://127.0.0.1:${typeof address === "object" ? address?.port : 0}`, asked, stop: () => (server.closeAllConnections(), server.close()) };
    }),
    ({ stop }) => Effect.sync(stop),
  );

describe("the addresses of a recording", () => {
  readsInOneChrome();

  for (const beside of ["alone", "beside a page read"] as const)
    test(`an address that stays closed, ${beside}`, async () => {
      const seen = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const closed = yield* site(() => ({ body: "<h1>Closed</h1>" }));
            const open = yield* site((path) =>
              path === "/redirect" ? { to: `${closed.origin}/redirected` } : path === "/hops" ? { to: "/redirect" } : { body: path === "/" ? "<main>Read</main>" : `<h1>Open</h1><a id="link" href="${closed.origin}/clicked">Link</a><form method="post" action="${closed.origin}/posted"><button id="send">Send</button></form>` },
            );
            const targetId = yield* Effect.acquireRelease(blank(browser), (id) => Effect.ignore(browser.call("Target.closeTarget", { targetId: id })));
            const { id } = yield* attach(browser, targetId);
            const call = (method: string, params: object = {}) => browser.call(method, params, id);
            const events = yield* browser.events;
            const refused: Array<string> = [];
            const judge = Effect.gen(function* () {
              const { method, params, sessionId } = yield* PubSub.take(events);
              if (sessionId !== id || method !== "Fetch.requestPaused" || !isPaused(params)) return;
              const { requestId, request } = params;
              if (URL.parse(request.url)?.origin === open.origin) return yield* Effect.ignore(call("Fetch.continueRequest", { requestId }));
              refused.push(new URL(request.url).pathname);
              yield* Effect.ignore(call("Fetch.failRequest", { requestId, errorReason: "Aborted" }));
            });
            yield* Effect.forkScoped(Effect.forever(judge));
            yield* call("Page.enable");
            yield* prepared(browser)(id);
            yield* call("Fetch.enable", { patterns: [{ urlPattern: "*", resourceType: "Document", requestStage: "Request" }] });
            const ask = (expression: string) => Effect.map(Effect.flatMap(call("Runtime.evaluate", { expression, returnByValue: true }), Schema.decodeUnknownEffect(Answer)), ({ result }) => result.value);
            const goes = (to: string) => Effect.andThen(call("Page.navigate", { url: to }), Effect.sleep(Duration.millis(700)));
            const at = Effect.orElseSucceed(ask("location.href"), () => "unread");
            const reading = beside === "alone" ? undefined : yield* Effect.forkScoped(Effect.scoped(Effect.flatMap(readerAt(browser, open.origin), (reader) => reader.visit(visitTo(`${open.origin}/`, { ...whole, quiet: { forMs: 12_000, withinMs: 30_000 } })))));
            if (reading !== undefined) yield* Effect.sleep(Duration.millis(1_500));
            const steps: Record<string, unknown> = {};
            const where = (name: string) => Effect.map(at, (now) => void (steps[name] = String(now).replace(open.origin, "")));
            yield* goes(`${open.origin}/work`);
            yield* where("open");
            yield* goes(`${closed.origin}/navigated`);
            yield* where("navigated");
            yield* goes(`${open.origin}/redirect`);
            yield* where("redirected");
            yield* goes(`${open.origin}/hops`);
            yield* where("hops");
            for (const [name, script] of [["clicked", `document.getElementById("link").click()`], ["posted", `document.getElementById("send").click()`], ["script", `location.href = "${closed.origin}/script"`], ["frame", `document.body.append(Object.assign(document.createElement("iframe"), { src: "${closed.origin}/frame" }))`]] as const) {
              yield* goes(`${open.origin}/work`);
              yield* ask(`void (${script})`);
              yield* Effect.sleep(Duration.millis(500));
              yield* where(name);
            }
            const stillReading = reading === undefined ? "none" : reading.pollUnsafe() === undefined;
            const read = reading === undefined ? "none" : textIn(yield* Effect.orDie(Fiber.join(reading)));
            yield* goes(`${open.origin}/after`);
            yield* where("after");
            yield* goes(`${closed.origin}/afterwards`);
            return { steps, refused, reached: closed.asked, asked: open.asked, stillReading, read };
          }),
        ),
      );
      say(`addresses ${beside}`, seen);
      expect(seen.reached).toEqual([]);
    }, 90_000);
});
