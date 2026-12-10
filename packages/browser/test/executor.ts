import { beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { BunServices } from "@effect/platform-bun";
import type { SessionReply, SessionRequest } from "@ownmcp/core/executor";
import { FixtureSite, layer as siteLayer } from "@ownmcp/fixture-site";
import { Duration, Effect, Exit, Layer, Option, Ref, Schema, Scope } from "effect";
import { type AppChromeExecutor, bindAppChrome } from "../executor.ts";
import { locate } from "../locator.ts";
import { layoutIn } from "../profile.ts";
import { type Generation, generation } from "../supervisor.ts";

const account = "account-a";

const services = Layer.mergeAll(BunServices.layer, siteLayer);

const run = <A, E>(effect: Effect.Effect<A, E, Layer.Success<typeof services> | Scope.Scope>) => Effect.runPromise(Effect.provide(Effect.scoped(effect), services));

let executable = "";

beforeAll(async () => {
  executable = (await Effect.runPromise(locate)).executable;
});

const Created = Schema.Struct({ targetId: Schema.String });
const Attached = Schema.Struct({ sessionId: Schema.String });
const Evaluated = Schema.Struct({ result: Schema.Struct({ value: Schema.optionalKey(Schema.Unknown) }) });

const data = Effect.acquireRelease(
  Effect.promise(() => mkdtemp(path.join(tmpdir(), "ownmcp-executor-"))),
  (directory) => Effect.promise(() => rm(directory, { recursive: true, force: true })),
);

const started = (directory: string) => generation({ executable, layout: layoutIn(directory), admission: Effect.void });

const opened = (browser: Generation, origin: string) =>
  Effect.gen(function* () {
    const { targetId } = yield* Effect.flatMap(browser.call("Target.createTarget", { url: `${origin}/`, background: true }), Schema.decodeUnknownEffect(Created));
    const { sessionId } = yield* Effect.flatMap(browser.call("Target.attachToTarget", { targetId, flatten: true }), Schema.decodeUnknownEffect(Attached));
    const evaluate = (expression: string) =>
      Effect.map(
        Effect.flatMap(browser.call("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }, sessionId), Schema.decodeUnknownEffect(Evaluated)),
        (evaluated) => evaluated.result.value,
      );
    for (let attempt = 0; attempt < 100; attempt++) {
      if ((yield* evaluate(`document.readyState === "complete" && location.origin === ${JSON.stringify(origin)}`)) === true) break;
      yield* Effect.sleep(Duration.millis(100));
    }
    return { targetId, evaluate };
  });

const signIn = (page: Effect.Success<ReturnType<typeof opened>>, who: "a" | "b") =>
  page.evaluate(`fetch("/session", { method: "POST", body: JSON.stringify({ account: "${who}" }) }).then((response) => response.status)`);

const bound = (browser: Generation, target: string, origin: string, current: Effect.Effect<Option.Option<Generation>> = Effect.succeed(Option.some(browser))) =>
  bindAppChrome({ generation: browser, current, target, account, subject: "a", origin, proof: { url: "/session", subject: ["account", "id"] } });

const signedIn = Effect.gen(function* () {
  const site = yield* FixtureSite;
  const browser = yield* started(yield* data);
  const page = yield* opened(browser, site.origin);
  yield* signIn(page, "a");
  const executor = yield* bound(browser, page.targetId, site.origin);
  return { site, browser, page, executor };
});

const get = (operation: string, url: string, extra: Partial<SessionRequest> = {}): SessionRequest => ({ account, operation, method: "GET", url, ...extra });

const outcome = (effect: Effect.Effect<SessionReply, { readonly _tag: string }>) =>
  Effect.map(Effect.exit(effect), (exit) => (Exit.isSuccess(exit) ? { status: exit.value.status } : { failure: Exit.findErrorOption(exit).pipe(Option.map((error) => error._tag), Option.getOrUndefined) }));

const waitFor = <A>(read: Effect.Effect<A>, holds: (value: A) => boolean) =>
  Effect.gen(function* () {
    let value = yield* read;
    for (let attempt = 0; attempt < 50 && !holds(value); attempt++) {
      yield* Effect.sleep(Duration.millis(100));
      value = yield* read;
    }
    return value;
  });

describe("the Chrome executor against the fixture site", () => {
  test("a request to a second origin is refused inside the page, and the second origin sees no request", async () => {
    const observed = await run(
      Effect.gen(function* () {
        const { site, executor } = yield* signedIn;
        return {
          own: yield* outcome(executor.read(get("conversation.list", "/api/conversations"))),
          absolute: yield* outcome(executor.read(get("conversation.list", `${site.secondOrigin}/landing`))),
          second: yield* site.secondOriginRequests,
        };
      }),
    );
    expect(observed).toEqual({ own: { status: 200 }, absolute: { failure: "OriginDenied" }, second: 0 });
  }, 60_000);

  test("a redirect returns Redirected and is not followed", async () => {
    const observed = await run(
      Effect.gen(function* () {
        const { site, executor } = yield* signedIn;
        return {
          once: yield* outcome(executor.read(get("redirect", "/redirect/302"))),
          chain: yield* outcome(executor.read(get("redirect", "/redirect/chain"))),
          first: (yield* site.count("redirect")).requests,
          second: yield* site.secondOriginRequests,
        };
      }),
    );
    expect(observed).toEqual({ once: { failure: "Redirected" }, chain: { failure: "Redirected" }, first: 2, second: 0 });
  }, 60_000);

  test("a body over the ceiling fails, and the site sees the reader cancelled", async () => {
    const observed = await run(
      Effect.gen(function* () {
        const { site, executor } = yield* signedIn;
        const result = yield* outcome(executor.read(get("stream", "/api/stream")));
        return { result, ends: yield* waitFor(site.streamEnds, (ends) => ends.cancelled + ends.completed > 0) };
      }),
    );
    expect(observed).toEqual({ result: { failure: "CeilingReached" }, ends: { cancelled: 1, completed: 0 } });
  }, 60_000);

  test("an account switch during a read returns SessionChanged in place of the reply", async () => {
    const observed = await run(
      Effect.gen(function* () {
        const { site, page, executor } = yield* signedIn;
        const result = yield* outcome(executor.read(get("session", "/session", { method: "POST", body: JSON.stringify({ account: "b" }) })));
        const now = yield* page.evaluate(`fetch("/session").then((response) => response.json()).then((body) => body.account.id)`);
        return { result, now, sessions: (yield* site.count("session")).requests };
      }),
    );
    expect(observed).toEqual({ result: { failure: "SessionChanged" }, now: "b", sessions: 5 });
  }, 60_000);

  test("a new browser generation gives SessionChanged, no generation gives SessionUnavailable, and neither sends the read", async () => {
    const observed = await run(
      Effect.gen(function* () {
        const site = yield* FixtureSite;
        const directory = yield* data;
        const first = yield* Scope.make();
        const before = yield* Scope.provide(started(directory), first);
        const page = yield* Scope.provide(opened(before, site.origin), first);
        yield* signIn(page, "a");
        const current = yield* Ref.make(Option.some(before));
        const executor: AppChromeExecutor = yield* bound(before, page.targetId, site.origin, Ref.get(current));
        yield* Scope.close(first, Exit.void);
        yield* Ref.set(current, Option.some(yield* started(directory)));
        const replaced = yield* outcome(executor.read(get("conversation.list", "/api/conversations")));
        yield* Ref.set(current, Option.none());
        const gone = yield* outcome(executor.read(get("conversation.list", "/api/conversations")));
        return { replaced, gone, reads: (yield* site.count("conversations")).requests };
      }),
    );
    expect(observed).toEqual({ replaced: { failure: "SessionChanged" }, gone: { failure: "SessionUnavailable" }, reads: 0 });
  }, 90_000);

  test("a read while another subject is signed in fails with SessionChanged and never reaches the cache", async () => {
    const observed = await run(
      Effect.gen(function* () {
        const { site, page, executor } = yield* signedIn;
        const cache: Array<SessionReply> = [];
        yield* signIn(page, "b");
        const result = yield* outcome(Effect.tap(executor.read(get("message.list", "/api/conversations/b-1/messages")), (reply) => Effect.sync(() => cache.push(reply))));
        return { result, cache: cache.length, reads: (yield* site.count("messages")).requests };
      }),
    );
    expect(observed).toEqual({ result: { failure: "SessionChanged" }, cache: 0, reads: 0 });
  }, 60_000);

  test("a read that needs an HttpOnly cookie gives UpstreamChanged and sends nothing, and a readable cookie reaches its header", async () => {
    const observed = await run(
      Effect.gen(function* () {
        const { site, executor } = yield* signedIn;
        const sessions = (yield* site.count("session")).requests;
        const hidden = yield* outcome(executor.read(get("session", "/session", { cookieHeaders: { "x-session": "sid" } })));
        const after = (yield* site.count("session")).requests;
        const sent = yield* outcome(
          executor.write(get("message.send", "/api/conversations/a-1/messages", { method: "POST", body: JSON.stringify({ text: "hello" }), cookieHeaders: { "x-csrf-token": "csrf" } })),
        );
        return { hidden, proofsOnly: after - sessions, sent, effects: (yield* site.count("send")).effects };
      }),
    );
    expect(observed).toEqual({ hidden: { failure: "UpstreamChanged" }, proofsOnly: 1, sent: { status: 201 }, effects: 1 });
  }, 60_000);
});
