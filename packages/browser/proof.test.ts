import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ToolResultError } from "@ownmcp.dev/contracts/errors";
import { makeDispatcher, type ReadBinding, settingsOf } from "@ownmcp.dev/core/dispatcher";
import { AccountPaused, ExecutorLease, fixedLease, type ProbeRole, type SessionRequest } from "@ownmcp.dev/core/executor";
import { MirrorAnswers } from "@ownmcp.dev/core/mirror-answers";
import { DateTime, Deferred, Duration, Effect, Exit, Fiber, Layer, Option, Result, type Schema } from "effect";
import { Digest } from "effect/crypto";
import { TestClock } from "effect/testing";
import { layerZones } from "../core/schedule.ts";
import { always, limitsOf, session } from "../core/test/dispatch.ts";
import { runAt, start, withJournal } from "../core/test/journal-store.ts";
import { bindAppChrome } from "./executor.ts";
import type { PageOutcome } from "./page.ts";
import { account, probeAt } from "./test/chrome.ts";
import { type Answer, bare, beforeWrite, boundOn, type Called, challenge, checkpointed, classOf, conversation, countedOver, dispatchedOver, doubled, executorOver, listBinding, located, origin, readOver, reply, type Route, routes, sendBinding, sending, signedInA, written } from "./test/exchange.ts";

const read = readOver("own");

describe("the proof exchange behind a simulated page", () => {
  test.each(routes)("%s Chrome: classifies each proof reply as the dispatcher and the probe decoder would, and sends no operation request after a failed proof", async (route) => {
    const counted = countedOver(route);
    const observed = {
      retryAfterTwo: await counted([reply(429, {}, { "retry-after": "2" })]),
      retryAfterLong: await counted([reply(429, {}, { "retry-after": "120" })]),
      retryAfterNone: await counted([reply(429, {})]),
      checkpoint: await counted([reply(200, "Verify it is you")], conversation, probeAt(origin, checkpointed)),
      cooldownFirst: await counted([reply(429, "Verify it is you")], conversation, probeAt(origin, checkpointed)),
      redirected: await counted([{ kind: "redirected" }]),
      signedOut: await counted([reply(401, { error: "signed-out" })]),
      unknownStatus: await counted([reply(500, {})]),
      denied: await counted([reply(999, {})]),
      deniedFirst: await counted([reply(999, "Verify it is you", { "retry-after": "120" })], conversation, probeAt(origin, checkpointed)),
      cookie: await counted([{ kind: "cookie", name: "csrf", header: "x-csrf-token", url: `${origin}/session` }]),
      header: await counted([{ kind: "header", header: "x-unsettable" }]),
      otherSubject: await counted([reply(200, { account: { id: "b", name: "Bo" } })]),
      noSubject: await counted([reply(200, {})]),
      failed: await counted([{ kind: "failed", message: "offline" }]),
      ceiling: await counted([{ kind: "ceiling" }]),
      originDenied: await counted([{ kind: "originDenied" }]),
      timeout: await counted([{ kind: "timeout" }]),
    };
    expect(observed).toEqual({
      retryAfterTwo: { result: { proof: "Throttled", until: 2_000 }, fetches: 1 },
      retryAfterLong: { result: { proof: "Throttled", until: 120_000 }, fetches: 1 },
      retryAfterNone: { result: { proof: "Throttled", until: 60_000 }, fetches: 1 },
      checkpoint: { result: { proof: "Rejected", error: "AccountCheckpoint" }, fetches: 1 },
      cooldownFirst: { result: { proof: "Throttled", until: 60_000 }, fetches: 1 },
      redirected: { result: { proof: "Redirected" }, fetches: 1 },
      signedOut: { result: { proof: "Rejected", error: "SignedOut" }, fetches: 1 },
      unknownStatus: { result: { proof: "UpstreamChanged" }, fetches: 1 },
      denied: { result: { proof: "Rejected", error: "RequestDenied", until: 3_600_000 }, fetches: 1 },
      deniedFirst: { result: { proof: "Rejected", error: "RequestDenied", until: 120_000 }, fetches: 1 },
      cookie: { result: route === "own" ? { proof: "Rejected", error: "SignedOut" } : { proof: "UpstreamChanged", derived: "x-csrf-token" }, fetches: 0 },
      header: { result: { proof: "UpstreamChanged", derived: "x-unsettable" }, fetches: 0 },
      otherSubject: { result: { failure: "SessionChanged" }, fetches: 1 },
      noSubject: { result: { failure: "SessionChanged" }, fetches: 1 },
      failed: { result: { proof: "ReplyLost" }, fetches: 1 },
      ceiling: { result: { failure: "SessionChanged" }, fetches: 1 },
      originDenied: { result: { failure: route === "own" ? "SessionChanged" : "OriginDenied" }, fetches: 0 },
      timeout: { result: { proof: "ReplyLost" }, fetches: 1 },
    });
  });

  test.each(routes)("%s Chrome: a proof answered 429 is Throttled and sends no operation request, also where the probe itself would read the account from that reply", async (route) => {
    const readsAnyReply: ProbeRole = { ...probeAt(origin), decode: () => Effect.succeed({ _tag: "Subject", subject: "a" }) };
    expect(await countedOver(route)([reply(429, { account: { id: "a" } })], conversation, readsAnyReply)).toEqual({ result: { proof: "Throttled", until: 60_000 }, fetches: 1 });
  });

  test.each(routes)("%s Chrome: a read whose own reply names another account gives SessionChanged, and one that names the account gives its reply", async (route) => {
    const after = (id: string) => countedOver(route)([signedInA, reply(200, { account: { id }, items: [] })]);
    expect({ other: await after("b"), own: await after("a") }).toEqual({ other: { result: { failure: "SessionChanged" }, fetches: 2 }, own: { result: { status: 200 }, fetches: 2 } });
  });

  test("a probe without its cookie is a changed site for an account without a sign-in, and sends no request", async () => {
    const observed = await Effect.runPromise(
      Effect.gen(function* () {
        const { generation, fetches } = yield* doubled([{ kind: "cookie", name: "consent", header: "x-consent", url: `${origin}/open/consent` }]);
        const executor = yield* boundOn(generation, probeAt(origin), { _tag: "Anonymous" });
        return { result: classOf(yield* Effect.flip(executor.read(bare))), fetches: fetches() };
      }),
    );
    expect(observed).toEqual({ result: { proof: "UpstreamChanged", derived: "x-consent" }, fetches: 0 });
  });

  test.each(routes)("%s Chrome: returns a read that names no account only after a second proof of the same account in the same document", async (route) => {
    const counted = countedOver(route);
    const answered = reply(200, { items: ["secret of b"] });
    const after = (...second: ReadonlyArray<Answer>) => counted([signedInA, answered, ...second], bare);
    const observed = {
      same: await after(signedInA),
      otherAccount: await after(reply(200, { account: { id: "b", name: "Ben" } })),
      noAccount: await after(reply(200, {})),
      signedOut: await after(reply(401, { error: "signed-out" })),
      throttled: await after(reply(429, {}, { "retry-after": "120" })),
      redirected: await after({ kind: "redirected" }),
      timeout: await after({ kind: "timeout" }),
      offline: await after({ kind: "failed", message: "offline" }),
      lostDocument: await after("evaluationLost"),
      lostTab: await after("pipeLost"),
      replacedDocument: await counted([signedInA, { replaced: answered }, signedInA], bare),
      refusedRead: await counted([signedInA, reply(404, {})], bare),
      namedInReply: await counted([signedInA, reply(200, { account: { id: "a" }, items: [] })]),
    };
    expect(observed).toEqual({
      same: { result: { status: 200 }, fetches: 3 },
      otherAccount: { result: { failure: "SessionChanged" }, fetches: 3 },
      noAccount: { result: { failure: "SessionChanged" }, fetches: 3 },
      signedOut: { result: { proof: "Rejected", error: "SignedOut" }, fetches: 3 },
      throttled: { result: { proof: "Throttled", until: 120_000 }, fetches: 3 },
      redirected: { result: { proof: "Redirected" }, fetches: 3 },
      timeout: { result: { proof: "ReplyLost" }, fetches: 3 },
      offline: { result: { proof: "ReplyLost" }, fetches: 3 },
      lostDocument: { result: { failure: "SessionChanged" }, fetches: 2 },
      lostTab: { result: { failure: route === "own" ? "SessionUnavailable" : "SessionChanged" }, fetches: 2 },
      replacedDocument: { result: { failure: "SessionChanged" }, fetches: 2 },
      refusedRead: { result: { status: 404 }, fetches: 2 },
      namedInReply: { result: { status: 200 }, fetches: 2 },
    });
  });

  test.each(routes)("%s Chrome: asks for no second proof after a write, and sends no write without a condition of the site", async (route) => {
    const counted = countedOver(route);
    const unconditioned: SessionRequest = { ...bare, operation: "message.send", method: "POST", body: "{}" };
    const conditioned: SessionRequest = { ...unconditioned, subject: { provider: "the site applies a write only for the account the request names", mismatch: 412 } };
    const observed = { conditioned: await counted([signedInA, reply(201, { id: "m-1" })], conditioned, undefined, "write"), unconditioned: await counted([], unconditioned, undefined, "write") };
    expect(observed).toEqual({ conditioned: { result: { status: 201 }, fetches: 2 }, unconditioned: { result: { failure: "UpstreamChanged" }, fetches: 0 } });
  });

  test.each(routes)("%s Chrome: the mismatch status of the condition is the reply of a write and gives SessionChanged for a read, and a write whose proof names another account sends nothing", async (route) => {
    const counted = countedOver(route);
    const conditioned: SessionRequest = { ...bare, subject: { provider: "the site answers only for the account the request names", mismatch: 412 } };
    const mismatched = [signedInA, reply(412, {})];
    const otherPerson = reply(200, { account: { id: "b" } });
    const observed = { read: await counted(mismatched, conditioned, undefined, "read"), write: await counted(mismatched, conditioned, undefined, "write"), unsent: await counted([otherPerson], conditioned, undefined, "write") };
    expect(observed).toEqual({ read: { result: { failure: "SessionChanged" }, fetches: 2 }, write: { result: { status: 412 }, fetches: 2 }, unsent: { result: { failure: "SessionChanged" }, fetches: 1 } });
  });

  test("a proof the page never answers gives SessionChanged for a lost evaluation and SessionUnavailable for a lost pipe, with no operation request", async () => {
    const lost = await read(["evaluationLost"]);
    const pipe = await read(["pipeLost"]);
    expect([lost, pipe].map(({ result, evaluations }) => ({ result, evaluations }))).toEqual([
      { result: { failure: "SessionChanged" }, evaluations: 1 },
      { result: { failure: "SessionUnavailable" }, evaluations: 1 },
    ]);
  });

  test.each(routes)("%s Chrome: sends the probe's request with its method, URL, body, headers and cookie headers, and answers a read equal to it in every field with that one exchange", async (route) => {
    const read = readOver(route);
    const probe = probeAt(origin);
    const sentProbe: SessionRequest = {
      ...probe.request(),
      method: "POST",
      body: "{}",
      headers: { "csrf-token": "t-1" },
      cookieHeaders: { "x-csrf-token": { cookie: "csrf", transform: "unquote" } },
    };
    const declared: ProbeRole = { ...probe, request: () => sentProbe };
    const same = await read([signedInA], sentProbe, declared);
    const near = await Promise.all(
      [
        { operation: "account.show" },
        { method: "PUT" },
        { url: `${origin}/session?again=1` },
        { headers: { "csrf-token": "t-2" } },
        { cookieHeaders: { "x-csrf-token": { cookie: "csrf", transform: "raw" as const } } },
        { body: "{ }" },
      ].map((change) => read([signedInA, signedInA], { ...sentProbe, ...change }, declared)),
    );
    const plain = await read([signedInA, reply(200, { account: { id: "a" }, items: [] })]);
    const [first] = same.sent;
    expect({
      sent: first === undefined ? undefined : { method: first.method, url: first.url, body: first.body, headers: first.headers, cookieHeaders: first.cookieHeaders },
      same: { result: same.result, evaluations: same.evaluations },
      near: near.map(({ result, evaluations }) => ({ result, evaluations })),
      plain: { result: plain.result, evaluations: plain.evaluations },
    }).toEqual({
      sent: { method: "POST", url: `${origin}/session`, body: "{}", headers: { "csrf-token": "t-1", ...(route === "own" ? {} : { "Content-Type": "text/plain;charset=UTF-8" }) }, cookieHeaders: { "x-csrf-token": { cookie: "csrf", transform: "unquote" } } },
      same: { result: { status: 200 }, evaluations: 1 },
      near: Array.from({ length: 6 }, () => ({ result: { status: 200 }, evaluations: 2 })),
      plain: { result: { status: 200 }, evaluations: 2 },
    });
  });
});

describe("the probe redirect observed through network events", () => {
  const observedRead = (answer: Answer, proof: ProbeRole) =>
    Effect.gen(function* () {
      const double = yield* doubled([answer]);
      const executor = yield* boundOn(double.generation, proof);
      const exit = yield* Effect.exit(executor.read(conversation));
      const failure = Option.getOrUndefined(Exit.findErrorOption(exit));
      return { result: classOf(failure), fetches: double.fetches(), observing: double.observing(), traced: JSON.stringify(failure ?? {}).includes("token-7") };
    }).pipe(Effect.runPromise);

  test("settles a redirect of this session's probe by the role's location marker, and leaves every other redirect Redirected with no trace of the target", async () => {
    const marked = probeAt(origin, located);
    const [checkpoint, login, foreign, otherSession, otherRequest, unmarked] = await Promise.all([
      observedRead({ moved: { to: challenge } }, marked),
      observedRead({ moved: { to: `${origin}/login` } }, marked),
      observedRead({ moved: { to: "http://127.0.0.1:8788/checkpoint/challenge/token-7" } }, marked),
      observedRead({ moved: { to: challenge, session: "other" } }, marked),
      observedRead({ moved: { to: challenge, from: `${origin}/api/conversations` } }, marked),
      observedRead({ moved: { to: challenge } }, probeAt(origin)),
    ]);
    const observed = { checkpoint, login, foreign, otherSession, otherRequest, unmarked };
    const redirected = (observing: number) => ({ result: { proof: "Redirected" as const }, fetches: 1, observing, traced: false });
    expect(observed).toEqual({
      checkpoint: { result: { proof: "Rejected", error: "AccountCheckpoint" }, fetches: 1, observing: 1, traced: false },
      login: redirected(1),
      foreign: redirected(1),
      otherSession: redirected(1),
      otherRequest: redirected(1),
      unmarked: redirected(0),
    });
  });
});

describe("the witness of a probe", () => {
  const witnessed = (answers: ReadonlyArray<Answer>, proof: ProbeRole, request = conversation) =>
    Effect.gen(function* () {
      const double = yield* doubled(answers);
      const seen: Array<string> = [];
      let connection = 1;
      const witness = Effect.sync(() => {
        const began = connection;
        return (sign: string) => Effect.sync(() => void seen.push(`${sign} of ${began}`));
      });
      const executor = yield* bindAppChrome({ generation: double.generation, current: Effect.succeed(Option.some(double.generation)), target: "t", targetType: "page", account, identity: { _tag: "Subject", subject: "a" }, origin, proof, witness });
      const reading = yield* Effect.forkChild(Effect.exit(executor.read(request)));
      yield* Effect.raceFirst(double.stalled, Fiber.await(reading));
      connection = 2;
      yield* Fiber.join(reading);
      return seen;
    }).pipe(Effect.runPromise);

  test("learns what the probe showed with the connection it began under, before and after a read, and nothing of the reply to the read itself", async () => {
    const byLocation = probeAt(origin, located);
    const signedOut = reply(401, { error: "signed-out" });
    const later = Effect.sleep(Duration.millis(20));
    expect({
      held: await witnessed([{ until: later, then: signedOut }], probeAt(origin)),
      redirected: await witnessed([{ moved: { to: challenge } }], byLocation),
      elsewhere: await witnessed([{ moved: { to: `${origin}/login` } }], byLocation),
      good: await witnessed([signedInA, reply(200, { account: { id: "a" } })], probeAt(origin)),
      reply: await witnessed([signedInA, signedOut], probeAt(origin)),
      after: await witnessed([signedInA, reply(200, {}), signedOut], probeAt(origin), bare),
      nobody: await witnessed([reply(200, {})], probeAt(origin)),
      throttled: await witnessed([reply(429, {})], probeAt(origin)),
    }).toEqual({
      held: ["unauthorized of 1"],
      redirected: ["checkpoint of 1"],
      elsewhere: [],
      good: ["signedIn of 1"],
      reply: ["signedIn of 1"],
      after: ["signedIn of 1", "unauthorized of 1"],
      nobody: [],
      throttled: [],
    });
  });
});

describe("a proof that waits for another proof", () => {
  test("gives up without the place of that proof, and the next one waits for it as well", async () => {
    const observed = await Effect.gen(function* () {
      const release = yield* Deferred.make<void>();
      const double = yield* doubled([{ until: Deferred.await(release), then: { kind: "failed", message: "lost" } }, { kind: "failed", message: "lost" }]);
      const executor = yield* boundOn(double.generation, probeAt(origin, located));
      const settles = Effect.replicateEffect(Effect.yieldNow, 20, { discard: true });
      const reading = Effect.forkChild(Effect.exit(executor.read(conversation)));
      const first = yield* reading;
      yield* double.stalled;
      const second = yield* reading;
      yield* settles;
      yield* Fiber.interrupt(second);
      const third = yield* reading;
      yield* settles;
      const early = double.sent.length;
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(first);
      yield* Fiber.join(third);
      return { early, sent: double.sent.length };
    }).pipe(Effect.runPromise);
    expect(observed).toEqual({ early: 1, sent: 2 });
  });
});

describe("a pause of the account inside the executor", () => {
  const pausable = () => {
    let paused = false;
    return {
      unpaused: Effect.suspend(() => (paused ? Effect.fail(new AccountPaused({ account })) : Effect.void)),
      pause: Effect.sync(() => {
        paused = true;
      }),
    };
  };

  const pausedInProof = (proof: ProbeRole, waiting: number, route: Route = "own") =>
    Effect.gen(function* () {
      const release = yield* Deferred.make<void>();
      const { unpaused, pause } = pausable();
      const double = yield* doubled([{ until: Deferred.await(release), then: signedInA }]);
      const executor = yield* executorOver(route, double, proof);
      const reading = Effect.map(Effect.exit(executor.read({ ...conversation, unpaused })), (exit) => (Exit.isSuccess(exit) ? "sent" : Option.getOrUndefined(Exit.findErrorOption(exit))?._tag));
      const first = yield* Effect.forkChild(reading);
      yield* double.stalled;
      const others = yield* Effect.forEach(Array.from({ length: waiting }), () => Effect.forkChild(reading));
      for (let turn = 0; turn < 20; turn += 1) yield* Effect.yieldNow;
      yield* pause;
      yield* Deferred.succeed(release, undefined);
      const outcomes = yield* Effect.forEach([first, ...others], Fiber.join);
      return { outcomes, evaluations: double.sent.length };
    }).pipe(Effect.runPromise);

  test("a pause during the proof of a read sends no operation request, and the reads that wait for their proof send none at all", async () => {
    expect({ alone: await pausedInProof(probeAt(origin), 0), everyday: await pausedInProof(probeAt(origin), 0, "everyday"), queued: await pausedInProof(probeAt(origin, located), 3) }).toEqual({
      alone: { outcomes: ["AccountPaused"], evaluations: 1 },
      everyday: { outcomes: ["AccountPaused"], evaluations: 1 },
      queued: { outcomes: ["AccountPaused", "AccountPaused", "AccountPaused", "AccountPaused"], evaluations: 1 },
    });
  });

  test.each(routes)("%s Chrome: a pause while the site answers a read that names no account asks for no second proof and returns no reply, and a write that is already sent keeps its answer", async (route) => {
    const pausedOnTheWay = (request: SessionRequest, effect: "read" | "write") =>
      Effect.gen(function* () {
        const { unpaused, pause } = pausable();
        const double = yield* doubled([signedInA, { until: pause, then: reply(200, { id: "m-1" }) }]);
        const executor = yield* executorOver(route, double, probeAt(origin));
        const exit = yield* Effect.exit(executor[effect]({ ...request, unpaused }));
        return { outcome: Exit.isSuccess(exit) ? exit.value.status : Option.getOrUndefined(Exit.findErrorOption(exit))?._tag, evaluations: double.sent.length };
      }).pipe(Effect.runPromise);
    const write: SessionRequest = { ...bare, operation: "message.send", method: "POST", body: "{}", subject: { provider: "the site applies a write only for the account the request names", mismatch: 412 } };
    expect({ read: await pausedOnTheWay(bare, "read"), write: await pausedOnTheWay(write, "write") }).toEqual({ read: { outcome: "AccountPaused", evaluations: 2 }, write: { outcome: 200, evaluations: 2 } });
  });
});

describe("the dispatcher over the proof exchange", () => {
  test("a write whose proof is redirected or throttled after the dispatch marker settles as rejected with no mutation, and a throttled one is refused locally on the next call", async () => {
    const redirect = await written({ kind: "redirected" });
    const cooldown = await written(reply(429, {}, { "retry-after": "2" }), probeAt(origin), true);
    const declared = await written(reply(503, {}), probeAt(origin, (recipe) => ({ ...recipe, auth: { ...recipe.auth, errors: [{ status: 401, error: "SignedOut" }, { status: 503, error: "Cooldown" }] } })));
    const until: ToolResultError = { _tag: "Cooldown", until: DateTime.makeUnsafe(start + 2_000), untilOrigin: "provider" };
    const fallback: ToolResultError = { _tag: "Cooldown", until: DateTime.makeUnsafe(start + 60_000), untilOrigin: "core" };
    const redirected: ToolResultError = { _tag: "Redirected" };
    expect({ redirect: { first: redirect.first, claims: redirect.claims, mutations: redirect.mutations }, cooldown: { ...cooldown, attempts: cooldown.attempts.length, later: cooldown.later.length }, declared: { first: declared.first, claims: declared.claims, mutations: declared.mutations } }).toEqual({
      redirect: { first: redirected, claims: [["settled", "rejected"]], mutations: 0 },
      cooldown: { first: until, again: until, sentAgain: 0, claims: [["settled", "rejected"]], attempts: 1, browsers: ["desktop"], later: 0, history: ["cooldown"], mutations: 0 },
      declared: { first: fallback, claims: [["settled", "rejected"]], mutations: 0 },
    });
  });

  test("a proof answered 999 gives RequestDenied, holds the next call without a request for one hour, and the same call after the hold sends once", async () => {
    const reading: Called = { tool: "conversation_read", input: {} };
    const heldAfter = async (called: Called, denied: ReadonlyArray<Answer>, served: ReadonlyArray<Answer>) => {
      const { first, again, sentAgain, later } = await dispatchedOver([...denied, reply(999, {}), ...served], called, probeAt(origin), true, Number.POSITIVE_INFINITY, ["intent-1"], 3_600_000);
      return { first, again, sentAgain, later };
    };
    const wholeWrite = [...beforeWrite, signedInA, reply(201, {})];
    const observed = {
      read: await heldAfter(reading, [], [signedInA, reply(200, { account: { id: "a" } })]),
      beforeWrite: await heldAfter(sending, [], wholeWrite),
      inWrite: await heldAfter(sending, beforeWrite, wholeWrite),
    };
    const held: ToolResultError = { _tag: "Cooldown", until: DateTime.makeUnsafe(start + 3_600_000), untilOrigin: "core" };
    const denied: ToolResultError = { _tag: "RequestDenied" };
    const expected = (status: number) => ({ first: denied, again: held, sentAgain: 0, later: [{ status }] });
    expect(observed).toEqual({ read: expected(200), beforeWrite: expected(201), inWrite: expected(201) });
  });

  test("a write whose proof is redirected to a declared checkpoint after the dispatch marker settles as rejected AccountCheckpoint with no mutation", async () => {
    const held = await written({ moved: { to: challenge } }, probeAt(origin, located));
    const checkpoint: ToolResultError = { _tag: "AccountCheckpoint", account: session.account };
    expect({ first: held.first, claims: held.claims, mutations: held.mutations }).toEqual({ first: checkpoint, claims: [["settled", "rejected"]], mutations: 0 });
  });

  test("a write whose account is paused during the proof after the dispatch marker sends nothing, and after the resume the same intent id sends once and then gets its receipt", async () => {
    const refused: ToolResultError = { _tag: "AccountPaused" };
    const alone = await written(signedInA, probeAt(origin), false, beforeWrite.length + 1);
    const resumed = await written(signedInA, probeAt(origin), false, beforeWrite.length + 1, { intents: ["intent-1", "intent-1"], answers: [...beforeWrite, signedInA, reply(201, {})] });
    expect({ alone, resumed: { first: resumed.first, later: resumed.later, claims: resumed.claims, mutations: resumed.mutations } }).toEqual({
      alone: { first: refused, again: undefined, sentAgain: 0, later: [], claims: [["settled", "rejected"]], attempts: [{ state: "rejected", retry: "as_is" }], browsers: ["desktop"], history: ["sessionLost"], mutations: 0 },
      resumed: { first: refused, later: [{ status: 201 }, { duplicateOf: expect.any(String), outcome: "committed" }], claims: [["settled", "rejected"], ["settled", "committed"]], mutations: 1 },
    });
  });

  test("a write stopped by its proof or its lost Chrome after the dispatch marker sends nothing, and the same intent id sends once", async () => {
    const outcomeOf = async (proofInWrite: Answer) => {
      const { first, later, attempts, mutations } = await written(proofInWrite, probeAt(origin), false, Number.POSITIVE_INFINITY, { intents: ["intent-1", "intent-1"], answers: [...beforeWrite, signedInA, reply(201, {})] });
      return { first, later, stored: attempts.map((attempt) => attempt?.state), mutations };
    };
    const once = (first: ToolResultError): Awaited<ReturnType<typeof outcomeOf>> => ({ first, later: [{ status: 201 }, { duplicateOf: expect.any(String), outcome: "committed" }], stored: ["rejected", "committed"], mutations: 1 });
    expect({
      signedOut: await outcomeOf(reply(401, { error: "signed-out" })),
      redirected: await outcomeOf({ kind: "redirected" }),
      pipeLost: await outcomeOf("pipeLost"),
    }).toEqual({ signedOut: once({ _tag: "SignedOut", account: session.account }), redirected: once({ _tag: "Redirected" }), pipeLost: once({ _tag: "SessionUnavailable" }) });
  });

  const lostKinds: ReadonlyArray<PageOutcome> = [{ kind: "failed", message: "Failed to fetch" }, { kind: "timeout" }];

  const wholeSend: ReadonlyArray<Answer> = [...beforeWrite, signedInA, reply(201, {})];

  test.each(lostKinds.flatMap((lost) => [{ lost, form: "watches no redirect", proof: probeAt(origin) }, { lost, form: "watches its redirects", proof: probeAt(origin, located) }]))(
    "a write whose last proof ends as $lost.kind and $form sends nothing, and the same intent id sends once",
    async ({ lost, proof }) => {
      const alone = await written(lost, proof);
      const resumed = await written(lost, proof, false, Number.POSITIVE_INFINITY, { intents: ["intent-1", "intent-1"], answers: wholeSend });
      const away: ToolResultError = { _tag: "NetworkUnavailable" };
      expect({ alone, resumed: { first: resumed.first, later: resumed.later, claims: resumed.claims, mutations: resumed.mutations } }).toEqual({
        alone: { first: away, again: undefined, sentAgain: 0, later: [], claims: [["settled", "rejected"]], attempts: [{ state: "rejected", retry: "as_is" }], browsers: ["desktop"], history: ["outcomeUnknown"], mutations: 0 },
        resumed: { first: away, later: [{ status: 201 }, { duplicateOf: expect.any(String), outcome: "committed" }], claims: [["settled", "rejected"], ["settled", "committed"]], mutations: 1 },
      });
    },
  );

  test.each(lostKinds)("a write that has left and ends as $kind stays unknown, and the same intent id sends nothing more", async (lost) => {
    const { first, later, claims, attempts, mutations } = await written(signedInA, probeAt(origin), false, Number.POSITIVE_INFINITY, { intents: ["intent-1", "intent-1"], answers: [lost] });
    const unknown: ToolResultError = { _tag: "OutcomeUnknown" };
    expect({ first, later, claims, attempts, mutations }).toEqual({ first: unknown, later: [unknown, unknown], claims: [["dispatched", "maybe_committed"]], attempts: [{ state: "maybe_committed", retry: "check_first" }], mutations: 1 });
  });

  test.each(routes)("%s Chrome: a write is recorded with the browser that sent it", async (route) => {
    const sent = await dispatchedOver([...beforeWrite, signedInA, reply(201, {})], sending, probeAt(origin), false, Number.POSITIVE_INFINITY, [], 1, { bound: (double, proof) => executorOver(route, double, proof) });
    expect({ first: sent.first, browsers: sent.browsers }).toEqual({ first: { status: 201 }, browsers: [route === "own" ? "desktop" : "companion"] });
  });

  test.each(routes.flatMap((route) => Array.from({ length: beforeWrite.length + 1 }, (_, step) => [route, step + 1] as const)))("%s Chrome: a call cancelled during its request %s sends nothing, and the same intent id sends once", async (route, cancelledAfter) => {
    const answers = cancelledAfter > beforeWrite.length ? [...beforeWrite, signedInA] : beforeWrite;
    const { first, later, attempts, mutations } = await dispatchedOver([...answers, ...wholeSend], sending, probeAt(origin), false, Number.POSITIVE_INFINITY, ["intent-1", "intent-1"], 1, { bound: (double, proof) => executorOver(route, double, proof), cancelledAfter });
    expect({ first, later, left: attempts[0], mutations }).toMatchObject({ first: { _tag: "NetworkUnavailable" }, later: [{ status: 201 }, { outcome: "committed" }], mutations: 1 });
  });

  test.each(routes)("%s Chrome: a call cancelled after its send keeps its outcome", async (route) => {
    const sent = await dispatchedOver([...beforeWrite, signedInA, reply(201, {})], sending, probeAt(origin), false, Number.POSITIVE_INFINITY, ["intent-1"], 1, { bound: (double, proof) => executorOver(route, double, proof), cancelledAfter: beforeWrite.length + 2 });
    expect({ first: sent.first, claims: sent.claims, mutations: sent.mutations }).toEqual({ first: { status: 201 }, claims: [["settled", "committed"]], mutations: 1 });
  });

  test("a proof that outlasts the time ceiling inside the write leaves the outcome unknown with no mutation", async () => {
    const stalled = await written("stalled");
    const unknown: ToolResultError = { _tag: "OutcomeUnknown" };
    expect({ first: stalled.first, claims: stalled.claims, mutations: stalled.mutations }).toEqual({ first: unknown, claims: [["dispatched", "maybe_committed"]], mutations: 0 });
  });

  test("a proof that outlasts the time ceiling in a read or in the first read of a write has no answer from the site, with no mutation", async () => {
    const outcomeOf = async (called: Called) => {
      const { first, claims, mutations } = await dispatchedOver(["stalled"], called);
      return { first, claims, mutations };
    };
    const noAnswer: ToolResultError = { _tag: "NetworkUnavailable" };
    expect({ read: await outcomeOf({ tool: "conversation_read", input: {} }), write: await outcomeOf(sending) }).toEqual({
      read: { first: noAnswer, claims: [["settled", "rejected"]], mutations: 0 },
      write: { first: noAnswer, claims: [["released", "not_sent"]], mutations: 0 },
    });
  });

  const together = (proof: ProbeRole, first: Called, answersOf: (released: Effect.Effect<void>) => ReadonlyArray<Answer>, cancelled = false, read = bare) =>
    Effect.gen(function* () {
      const directory = yield* Effect.acquireRelease(
        Effect.promise(() => mkdtemp(path.join(tmpdir(), "ownmcp-proof-"))),
        (made) => Effect.promise(() => rm(made, { recursive: true, force: true })),
      );
      const release = yield* Deferred.make<void>();
      const double = yield* doubled(answersOf(Deferred.await(release)));
      const executor = yield* boundOn(double.generation, proof);
      let stored = 0;
      const answers = MirrorAnswers.of({ get: () => Effect.succeed(Option.none()), update: () => Effect.sync(() => void (stored += 1)) });
      const listed = "conversation.other";
      const reading = (request: SessionRequest): ReadBinding => ({
        ...listBinding,
        operation: request.operation,
        allowance: { invocation: 1, roles: { [request.operation]: 1 } },
        task: { kind: "single", read: { request: () => request, decode: ({ status }) => Effect.succeed({ status }) } },
        mirror: { entity: "conversation", digest: "d", key: () => "c-1", maxAgeMs: 60_000, owns: () => true, scope: "conversation", text: () => "", attribution: () => ({ author: null }) },
      });
      return yield* withJournal(
        path.join(directory, "journal.sqlite"),
        (journal) =>
          Effect.gen(function* () {
            const dispatcher = yield* makeDispatcher<never>(journal, settingsOf(limitsOf(), always), { message_send: sendBinding, conversation_read: reading(read), conversation_list: reading({ ...conversation, operation: listed }) }, session).pipe(
              Effect.provideService(ExecutorLease, fixedLease(executor)),
              Effect.provideService(MirrorAnswers, answers),
              Effect.provide(Layer.mergeAll(Digest.layerWebCrypto, layerZones)),
            );
            const call = (called: Called) => Effect.map(Effect.result(dispatcher.dispatch(called)), (result): Schema.Json | ToolResultError => (Result.isSuccess(result) ? result.success.value : result.failure));
            const running = yield* Effect.forkChild(call(first));
            yield* double.stalled;
            const other = yield* Effect.forkChild(call({ tool: "conversation_list", input: {} }));
            while (!(yield* Effect.orDie(journal.claims)).some(({ operation, state }) => operation === listed && state !== "claimed")) yield* Effect.yieldNow;
            for (let turn = 0; turn < 50; turn += 1) yield* Effect.yieldNow;
            if (cancelled) yield* Fiber.interrupt(running);
            yield* Deferred.succeed(release, undefined);
            const outcomes = { running: cancelled ? "cancelled" : yield* Fiber.join(running), other: yield* Fiber.join(other), sent: double.sent.length, stored };
            yield* TestClock.adjust(3_600_000);
            return { ...outcomes, later: yield* call(first), storedLater: stored };
          }),
        { generation: "fresh" },
      );
    }).pipe(Effect.scoped, runAt);

  const denial: ToolResultError = { _tag: "RequestDenied" };
  const holding = (millis: number): ToolResultError => ({ _tag: "Cooldown", until: DateTime.makeUnsafe(start + millis), untilOrigin: "core" });

  test.each([
    [999, 3_600_000],
    [429, 60_000],
  ])("a proof answered %i after its caller cancelled still holds the account, and a read that waits behind it sends nothing", async (status, millis) => {
    const observed = await together(probeAt(origin, located), sending, (released) => [{ until: released, then: { kind: "reply", status, headers: {}, body: "" } }, ...beforeWrite, signedInA, reply(201, {})], true);
    expect(observed).toEqual({ running: "cancelled", other: holding(millis), sent: 1, stored: 0, later: { status: 201 }, storedLater: 0 });
  });

  test.each([
    ["whose reply names the account keeps its result", conversation, { account: { id: "a" }, items: [] }, [], { status: 200 }, 1],
    ["whose reply names no account gives no result and stores nothing without its second proof", bare, { items: ["secret of b"] }, [signedInA], holding(3_600_000), 0],
  ])("a read that has left when another call gets a 999, and %s", async (_, request, body, secondProof, running, stored) => {
    const answered: PageOutcome = { kind: "reply", status: 200, headers: {}, body: JSON.stringify(body) };
    const observed = await together(probeAt(origin), { tool: "conversation_read", input: {} }, (released) => [signedInA, { until: released, then: answered }, reply(999, {}), signedInA, answered, ...secondProof], false, request);
    expect(observed).toEqual({ running, other: denial, sent: 3, stored, later: { status: 200 }, storedLater: stored + 1 });
  });
});
