import { describe, expect, test } from "bun:test";
import path from "node:path";
import { type ToolResultError, toToolResult } from "@ownmcp/contracts/errors";
import { makeDispatcher, type ReadBinding, region, settingsOf, type WriteBinding } from "@ownmcp/core/dispatcher";
import { type CookieHeader, ExecutorLease, fixedLease, type SessionRequest, UpstreamChanged } from "@ownmcp/core/executor";
import { MirrorAnswers } from "@ownmcp/core/mirror-answers";
import type { ReadTool, WriteTool } from "@ownmcp/core/tool";
import { FixtureSite } from "@ownmcp/fixture-site";
import { Duration, Effect, Fiber, Layer, Option, Result, Schema, Semaphore } from "effect";
import { Digest } from "effect/crypto";
import { layerZones } from "../../core/schedule.ts";
import { always, decoded, fencedBy, grantedFor, limitsOf, session } from "../../core/test/dispatch.ts";
import { budgetOf, withJournal } from "../../core/test/journal-store.ts";
import { account, askedForA, bound, composeRead, data, get, opened, type Overrides, post, probeOn, run, signedInAt, signIn, started, tokenIn, waitFor } from "./chrome.ts";

const send = {
  name: "message_send",
  description: "Sends a message.",
  input: Schema.Struct({ text: Schema.String }),
  output: Schema.Struct({ status: Schema.Number }),
  annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
} as const satisfies WriteTool;

const accountShow = {
  name: "account_show",
  description: "Shows the signed-in account.",
  input: Schema.Struct({}),
  output: Schema.Struct({ account: Schema.Struct({ id: Schema.String, name: Schema.String }) }),
  annotations: { readOnlyHint: true },
} as const satisfies ReadTool;

const streamShow = {
  name: "stream_show",
  description: "Shows the stream.",
  input: Schema.Struct({}),
  output: Schema.Struct({}),
  annotations: { readOnlyHint: true },
} as const satisfies ReadTool;

const accountChecked = { ...accountShow, name: "account_checked", description: "Shows the account the request names." } as const satisfies ReadTool;

type Tools = typeof send | typeof accountShow | typeof accountChecked | typeof streamShow;

const granted = grantedFor({ [send.name]: "write", [accountShow.name]: "read", [accountChecked.name]: "read", [streamShow.name]: "read" });

const sendBinding = (origin: string, cookieHeaders: Readonly<Record<string, CookieHeader>>): WriteBinding => ({
  output: send.output,
  operation: "message.send",
  origin,
  class: "message",
  route: "send",
  weight: 1,
  allowance: { invocation: 3, roles: { "conversation.list": 1, compose: 1, "message.send": 1 } },
  task: {
    kind: "tokenThenWrite",
    live: { request: () => get("conversation.list", "/api/conversations"), decode: () => Effect.succeed("c-1") },
    token: { request: () => composeRead("c-1"), decode: tokenIn },
    write: {
      request: ({ input, token }) => post("message.send", "/api/conversations/c-1/messages", { ...Schema.decodeUnknownSync(send.input)(input), token }, { cookieHeaders }),
      decode: (reply) => (reply.status >= 200 && reply.status < 300 ? Effect.succeed({ status: reply.status }) : Effect.fail(new UpstreamChanged({ operation: "message.send" }))),
    },
    target: () => "c-1",
  },
});

const mirroredRead = (tool: ReadTool, origin: string, operation: string, url: string, extra: Partial<SessionRequest> = {}): ReadBinding => ({
  output: tool.output,
  operation,
  origin,
  class: "read",
  route: "read",
  weight: 1,
  allowance: { invocation: 1, roles: { [operation]: 1 } },
  task: { kind: "single", read: { request: () => get(operation, url, extra), decode: decoded(operation) } },
  mirror: { entity: operation, key: () => "self", maxAgeMs: 60_000, owns: () => true, scope: operation, text: () => "", attribution: () => ({ author: null }) },
});

const fillsInto = (fills: Array<string>) =>
  MirrorAnswers.of({
    get: () => Effect.succeed(Option.none()),
    update: (account, _entity, _key, next) =>
      Effect.sync(() => {
        next(Option.none());
        fills.push(account);
      }),
  });

type Parts = {
  readonly site: FixtureSite["Service"];
  readonly page: Effect.Success<ReturnType<typeof opened>>;
  readonly call: (tool: Tools["name"], input: Schema.Json) => Effect.Effect<{ readonly reply: Schema.Json } | { readonly error: ToolResultError }>;
  readonly fills: ReadonlyArray<string>;
  readonly spent: (kind: { readonly class: string; readonly route: string }) => Effect.Effect<number>;
  readonly claims: Effect.Effect<ReadonlyArray<{ readonly state: string; readonly outcome: string | null }>>;
  readonly closeTab: Effect.Effect<void>;
};

const dispatching = <A, E>(cookieHeaders: Readonly<Record<string, CookieHeader>>, extra: Overrides, use: (parts: Parts) => Effect.Effect<A, E>) =>
  Effect.gen(function* () {
    const directory = yield* data;
    const { site, browser, page, executor } = yield* signedInAt("/", undefined, extra);
    const fills: Array<string> = [];
    return yield* withJournal(
      path.join(directory, "dispatch.sqlite"),
      (journal) =>
        Effect.gen(function* () {
          const dispatcher = yield* makeDispatcher<Tools>(
            journal,
            settingsOf(limitsOf(), always),
            {
              message_send: sendBinding(site.origin, cookieHeaders),
              account_show: mirroredRead(accountShow, site.origin, "account.show", "/api/held"),
              account_checked: mirroredRead(accountChecked, site.origin, "account.checked", "/api/held", askedForA),
              stream_show: mirroredRead(streamShow, site.origin, "stream.show", "/api/stream"),
            },
            { ...session, authorities: fencedBy(Effect.succeed(granted)) },
          ).pipe(Effect.provideService(ExecutorLease, fixedLease(executor)), Effect.provideService(MirrorAnswers, fillsInto(fills)), Effect.provide(Layer.mergeAll(Digest.layerWebCrypto, layerZones)));
          return yield* use({
            site,
            page,
            fills,
            call: (tool, input) =>
              Effect.map(Effect.result(Effect.map(dispatcher.dispatch({ tool, input }), ({ value }) => value)), (result) => (Result.isSuccess(result) ? { reply: result.success } : { error: result.failure })),
            spent: (kind) => Effect.map(Effect.orDie(journal.balances(account, budgetOf(), kind)), (balances) => balances.route.spent),
            claims: Effect.map(Effect.orDie(journal.claims), (all) => all.map(({ state, outcome }) => ({ state, outcome }))),
            closeTab: Effect.asVoid(Effect.orDie(browser.call("Target.closeTarget", { targetId: page.targetId }))),
          });
        }),
      { generation: "fresh" },
    );
  });

const read = { class: "read", route: "read" } as const;
const message = { class: "message", route: "send" } as const;

const textOf = (result: { readonly reply: Schema.Json } | { readonly error: ToolResultError }) => ("error" in result ? toToolResult(result.error).content[0].text : "");

const switchedAndBack = (tool: "account_show" | "account_checked") =>
  dispatching({}, { proof: (origin) => probeOn(origin, "/api/held") }, ({ site, page, call, fills, spent }) =>
    Effect.gen(function* () {
      const proofHeld = yield* site.hold("held", "before");
      const reading = yield* Effect.forkChild(call(tool, {}));
      yield* proofHeld.reached;
      yield* signIn(page, "b");
      const operationHeld = yield* site.hold("held", "before");
      yield* proofHeld.release;
      yield* operationHeld.reached;
      yield* signIn(page, "a");
      yield* operationHeld.release;
      const switched = yield* Fiber.join(reading);
      const fillsAfterSwitch: ReadonlyArray<string> = [...fills];
      const control = yield* call(tool, {});
      const requests = (yield* site.count("held")).requests;
      const charged = yield* spent(read);
      return { switched, fillsAfterSwitch, control, fills, requests, charged, proofs: requests - charged };
    }),
  );

const switchedAway = {
  switched: { error: { _tag: "SessionChanged" } },
  fillsAfterSwitch: [],
  control: { reply: { account: { id: "a", name: expect.any(String) } } },
  fills: [account],
  requests: 4,
  charged: 2,
  proofs: 2,
} as const;

const lostTwice = (lose: (parts: Parts) => Effect.Effect<void>) =>
  dispatching({ "x-csrf-token": { cookie: "csrf", transform: "raw" } }, { timeLimit: 2_000 }, (parts) =>
    Effect.gen(function* () {
      const { site, call, claims } = parts;
      const applied = yield* site.hold("send", "after");
      const writing = yield* Effect.forkChild(call("message_send", { text: "hello" }));
      yield* applied.reached;
      yield* lose(parts);
      const first = yield* Fiber.join(writing);
      yield* applied.release;
      const second = yield* call("message_send", { text: "hello" });
      yield* Effect.sleep(Duration.seconds(5));
      const sends = yield* site.count("send");
      return { first, second, claims: yield* claims, effects: sends.effects, sends: sends.requests };
    }),
  );

const unknownOnce = {
  first: { error: { _tag: "OutcomeUnknown" } },
  second: { error: { _tag: "OutcomeUnknown" } },
  claims: [{ state: "dispatched", outcome: "maybe_committed" }],
  effects: 1,
  sends: 1,
} as const;

describe("the dispatcher over the Chrome executor", () => {
  test("a write whose header needs an HttpOnly cookie is released as not sent, names the header in its tool result, its two reads stay charged, and the site sees no send", async () => {
    const observed = await run(
      dispatching({ "x-session": { cookie: "sid", transform: "raw" } }, {}, ({ site, call, spent, claims }) =>
        Effect.gen(function* () {
          const result = yield* call("message_send", { text: "hello" });
          return {
            result,
            named: textOf(result).includes("x-session"),
            claims: yield* claims,
            spent: yield* spent(message),
            sends: (yield* site.count("send")).requests,
          };
        }),
      ),
    );
    expect(observed).toEqual({
      result: { error: { _tag: "UpstreamChanged", derived: "x-session" } },
      named: true,
      claims: [{ state: "released", outcome: "not_sent" }],
      spent: 2,
      sends: 0,
    });
  }, 60_000);

  test("a write whose page reaches the time ceiling after the site applied it settles as maybe committed, and the same call again is not sent", async () => {
    expect(await run(lostTwice(() => Effect.void))).toEqual(unknownOnce);
  }, 60_000);

  test("a write whose tab closes after the site applied it settles as maybe committed, and the same call again is not sent", async () => {
    expect(await run(lostTwice(({ closeTab }) => closeTab))).toEqual(unknownOnce);
  }, 60_000);

  test("a same-document switch to another account and back during a read checked by its reply returns nothing to the first account and fills no mirror", async () => {
    expect(await run(switchedAndBack("account_show"))).toEqual(switchedAway);
  }, 60_000);

  test("a same-document switch to another account and back during a read checked by the site returns nothing to the first account and fills no mirror", async () => {
    expect(await run(switchedAndBack("account_checked"))).toEqual(switchedAway);
  }, 60_000);

  test("a write whose account switches behind its last proof is refused by the site and settles as rejected, and a write for the first account then applies once", async () => {
    const observed = await run(
      dispatching({ "x-csrf-token": { cookie: "csrf", transform: "raw" } }, { proof: (origin) => probeOn(origin, "/api/held") }, ({ site, page, call, claims }) =>
        Effect.gen(function* () {
          let proof = yield* site.hold("held", "before");
          const writing = yield* Effect.forkChild(call("message_send", { text: "switched" }));
          for (let passed = 0; passed < 3; passed++) {
            yield* proof.reached;
            const next = yield* site.hold("held", "before");
            yield* proof.release;
            proof = next;
          }
          yield* proof.reached;
          yield* signIn(page, "b");
          yield* proof.release;
          const switched = yield* Fiber.join(writing);
          const afterSwitch = yield* site.count("send");
          yield* signIn(page, "a");
          const control = yield* call("message_send", { text: "control" });
          return { switched, afterSwitch: { requests: afterSwitch.requests, effects: afterSwitch.effects }, control, claims: yield* claims, effects: (yield* site.count("send")).effects };
        }),
      ),
    );
    expect(observed).toEqual({
      switched: { error: { _tag: "SessionChanged" } },
      afterSwitch: { requests: 1, effects: 0 },
      control: { reply: { status: 201 } },
      claims: [
        { state: "settled", outcome: "rejected" },
        { state: "settled", outcome: "committed" },
      ],
      effects: 1,
    });
  }, 60_000);

  test.each(["bare-error", "refusal"] as const)("a write whose reply is a %s is neither settled as committed nor read as a session change", async (reply) => {
    const observed = await run(
      dispatching({ "x-csrf-token": { cookie: "csrf", transform: "raw" } }, {}, ({ site, call, claims }) =>
        Effect.gen(function* () {
          yield* site.reply("send", [reply]);
          return { result: yield* call("message_send", { text: "hello" }), claims: yield* claims };
        }),
      ),
    );
    expect(observed).toEqual({ result: { error: { _tag: "OutcomeUnknown" } }, claims: [{ state: "dispatched", outcome: "maybe_committed" }] });
  }, 60_000);

  test("a read past the time ceiling is aborted in the page, returns no partial reply and fills no mirror", async () => {
    const observed = await run(
      dispatching({}, { timeLimit: 500, bodyCeiling: 16 * 1024 * 1024 }, ({ site, call, fills }) =>
        Effect.gen(function* () {
          const result = yield* call("stream_show", {});
          return { result, fills, ends: yield* waitFor("an end of the stream", site.streamEnds, (ends) => ends.cancelled + ends.completed > 0) };
        }),
      ),
    );
    expect(observed).toEqual({ result: { error: { _tag: "NetworkUnavailable" } }, fills: [], ends: { cancelled: 1, completed: 0 } });
  }, 60_000);
});

const sendTransport = { ...send, name: "send_transport", description: "Sends a message through the transport origin." } as const satisfies WriteTool;

const transportBinding = (origin: string): WriteBinding => ({
  output: sendTransport.output,
  operation: "transport.send",
  origin,
  class: "message",
  route: "send",
  weight: 1,
  allowance: { invocation: 3, roles: { session: 1, compose: 1, "transport.send": 1 } },
  task: {
    kind: "tokenThenWrite",
    live: { request: () => get("session", "/session"), decode: () => Effect.succeed("c-1") },
    token: { request: () => get("compose", "/transport/compose?conversation=c-1", { subject: { reply: ["account"] } }), decode: tokenIn },
    write: {
      request: ({ input, token }) => post("transport.send", "/transport/c-1", { ...Schema.decodeUnknownSync(send.input)(input), token }, { cookieHeaders: { "x-csrf-token": { cookie: "csrf", transform: "raw" } } }),
      decode: (reply) => (reply.status >= 200 && reply.status < 300 ? Effect.succeed({ status: reply.status }) : Effect.fail(new UpstreamChanged({ operation: "transport.send" }))),
    },
    target: () => "c-1",
  },
});

describe("the current authority around a write in Chrome", () => {
  test("B4: a revocation waits while the site holds the mutation of send_transport, returns after it, and a later write sends nothing", async () => {
    const observed = await run(
      Effect.gen(function* () {
        const directory = yield* data;
        const site = yield* FixtureSite;
        const browser = yield* started(directory);
        const page = yield* opened(browser, site.transportOrigin);
        yield* page.evaluate(`location.href = "/transport"`);
        yield* page.until(`location.pathname === "/transport" && document.readyState === "complete"`);
        yield* signIn(page, "a");
        const executor = yield* bound(browser, page.targetId, site.transportOrigin);
        const lock = yield* Semaphore.make(1);
        let live = grantedFor({ [sendTransport.name]: "write" });
        const authorities = region(lock.withPermits(1), Effect.sync(() => live));
        return yield* withJournal(
          path.join(directory, "dispatch.sqlite"),
          (journal) =>
            Effect.gen(function* () {
              const dispatcher = yield* makeDispatcher<typeof sendTransport>(journal, settingsOf(limitsOf(), always), { send_transport: transportBinding(site.transportOrigin) }, { ...session, authorities }).pipe(
                Effect.provideService(ExecutorLease, fixedLease(executor)),
                Effect.provide(Layer.mergeAll(Digest.layerWebCrypto, layerZones)),
              );
              const call = Effect.map(Effect.result(Effect.map(dispatcher.dispatch({ tool: "send_transport", input: { text: "hello" } }), ({ value }) => value)), (result) => (Result.isSuccess(result) ? { reply: result.success } : { error: result.failure }));
              const requests = Effect.map(Effect.all((["session", "compose", "transport"] as const).map((operation) => site.requestsAt("transport", operation))), (counts) => counts.reduce((sum, count) => sum + count, 0));
              const mutation = yield* site.hold("transport", "before");
              const writing = yield* Effect.forkChild(call);
              yield* mutation.reached;
              let returned = false;
              const setter = yield* Effect.forkChild(
                lock.withPermits(1)(
                  Effect.sync(() => {
                    live = { ...live, tools: [] };
                    returned = true;
                  }),
                ),
                { startImmediately: true },
              );
              yield* Effect.sleep(Duration.millis(200));
              const pendingWhileHeld = !returned;
              yield* mutation.release;
              const result = yield* Fiber.join(writing);
              yield* Fiber.join(setter);
              const effects = (yield* site.count("transport")).effects;
              const before = yield* requests;
              const later = yield* call;
              return { pendingWhileHeld, result, effects, returned, later, laterRequests: (yield* requests) - before };
            }),
          { generation: "fresh" },
        );
      }),
    );
    expect(observed).toEqual({ pendingWhileHeld: true, result: { error: { _tag: "OutcomeUnknown" } }, effects: 1, returned: true, later: { error: { _tag: "GrantDenied" } }, laterRequests: 0 });
  }, 60_000);
});
