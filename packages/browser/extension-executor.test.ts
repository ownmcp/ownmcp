import { describe, expect, test } from "bun:test";
import type { ToolResultError } from "@ownmcp.dev/contracts/errors";
import { AccountPaused, type ProbeRole, type SessionRequest } from "@ownmcp.dev/core/executor";
import { maxBodyBytes, type RequestOutcome } from "@ownmcp.dev/protocol/companion";
import { Deferred, Effect, Exit, Fiber, Option } from "effect";
import { advance, runAt } from "../core/test/journal-store.ts";
import { type ExtensionCall, type ExtensionPort, openExtensionLine } from "./extension-executor.ts";
import { account, probeAt } from "./test/chrome.ts";
import { type Answer, bare, beforeWrite, type Called, conversation, type Double, dispatchedOver, doubled, executorOver, origin, pickedOn, reply, sending, signedInA, withoutPick } from "./test/exchange.ts";

const reading: Called = { tool: "conversation_read", input: {} };

const everyday = { bound: (double: Double, proof: ProbeRole) => executorOver("everyday", double, proof) };

const dispatched = (answers: ReadonlyArray<Answer>, called: Called, intents: ReadonlyArray<string> = []) => dispatchedOver(answers, called, probeAt(origin), false, Number.POSITIVE_INFINITY, intents, 1, everyday);

const sendsOnce: ReadonlyArray<Answer> = [...beforeWrite, signedInA, reply(201, {})];

const ended = (exit: Exit.Exit<unknown, { readonly _tag: string }>) => (Exit.isSuccess(exit) ? "answered" : Option.getOrUndefined(Exit.findErrorOption(exit))?._tag);

const answeredHere: RequestOutcome = { kind: "reply", document: "l", status: 200, headers: {}, body: btoa(JSON.stringify({ account: { id: "a" } })) };

const settles = Effect.replicateEffect(Effect.yieldNow, 50, { discard: true });

const held = () => {
  const open: Array<{ readonly call: ExtensionCall; readonly answer: Effect.Effect<boolean> }> = [];
  const port: ExtensionPort = {
    ended: Effect.never,
    request: (call) =>
      Effect.gen(function* () {
        const answer = yield* Deferred.make<RequestOutcome>();
        open.push({ call, answer: Deferred.succeed(answer, answeredHere) });
        return yield* Deferred.await(answer);
      }),
  };
  const answerFirst = Effect.suspend(() => Effect.andThen(open[0]?.answer ?? Effect.die("No request is open."), settles));
  return { port, sent: () => open.length, answerFirst };
};

const fullLine = Effect.gen(function* () {
  const line = held();
  const executor = yield* pickedOn(line, probeAt(origin));
  const read = (request: SessionRequest = conversation) => Effect.tap(Effect.forkChild(Effect.exit(executor.read(request))), () => settles);
  const open = yield* Effect.forEach(Array.from({ length: 72 }), () => read());
  return { ...line, read, open };
});

describe("what the answer of the extension means", () => {
  type Meaning = { readonly read: ToolResultError; readonly write: ToolResultError; readonly settled: "rejected" | "maybe_committed"; readonly proof: ToolResultError };

  const unknown: ToolResultError = { _tag: "OutcomeUnknown" };
  const changed: ToolResultError = { _tag: "SessionChanged" };
  const away: ToolResultError = { _tag: "NetworkUnavailable" };
  const derived: ToolResultError = { _tag: "UpstreamChanged", derived: "x-csrf-token" };

  const meanings: ReadonlyArray<readonly [string, Answer, Meaning]> = [
    ["a denied origin", { extension: { kind: "originDenied" } }, { read: { _tag: "OriginDenied" }, write: { _tag: "OriginDenied" }, settled: "rejected", proof: { _tag: "OriginDenied" } }],
    ["no document", { extension: { kind: "noDocument" } }, { read: { _tag: "SessionUnavailable" }, write: { _tag: "SessionUnavailable" }, settled: "rejected", proof: changed }],
    ["a document that is gone", { extension: { kind: "documentGone" } }, { read: changed, write: changed, settled: "rejected", proof: changed }],
    ["a missing cookie", { extension: { kind: "cookieMissing", cookie: "csrf", header: "x-csrf-token" } }, { read: derived, write: unknown, settled: "maybe_committed", proof: derived }],
    ["a refused header", { extension: { kind: "headerRefused", header: "x-csrf-token" } }, { read: derived, write: unknown, settled: "maybe_committed", proof: derived }],
    ["an expired request", { extension: { kind: "expired" } }, { read: away, write: unknown, settled: "maybe_committed", proof: away }],
    ["a timeout", { extension: { kind: "timeout" } }, { read: away, write: unknown, settled: "maybe_committed", proof: away }],
    ["a failed request", { extension: { kind: "failed" } }, { read: away, write: unknown, settled: "maybe_committed", proof: away }],
    ["a redirect", { extension: { kind: "redirected" } }, { read: { _tag: "Redirected" }, write: { _tag: "Redirected" }, settled: "maybe_committed", proof: { _tag: "Redirected" } }],
    ["a body over the ceiling", { extension: { kind: "bodyTooLarge" } }, { read: { _tag: "ResultTooLarge" }, write: unknown, settled: "maybe_committed", proof: changed }],
    ["a reply of another document", { extension: { ...answeredHere, document: "m" } }, { read: changed, write: unknown, settled: "maybe_committed", proof: changed }],
    ["a port lost after the hand-over", "pipeLost", { read: changed, write: unknown, settled: "maybe_committed", proof: changed }],
    ["a port lost before the hand-over", "neverHandedOver", { read: changed, write: changed, settled: "rejected", proof: changed }],
  ];

  test.each(meanings)("%s ends a read, its proof, the preparation of a write and the write", async (_, answer, { read, write, settled, proof }) => {
    const [readDone, proofDone, prepared, wrote] = await Promise.all([
      dispatched([signedInA, answer], reading),
      dispatched([answer], reading),
      dispatched([...beforeWrite.slice(0, -1), answer, ...sendsOnce], sending, ["intent-1"]),
      dispatched([...beforeWrite, signedInA, answer], sending),
    ]);
    expect({ read: readDone.first, proof: proofDone.first, prepared: { first: prepared.first, claim: prepared.claims[0], later: prepared.later, mutations: prepared.mutations }, wrote: { first: wrote.first, claims: wrote.claims, mutations: wrote.mutations } }).toEqual({
      read,
      proof,
      prepared: { first: read, claim: ["released", "not_sent"], later: [{ status: 201 }], mutations: 1 },
      wrote: { first: write, claims: [[settled === "rejected" ? "settled" : "dispatched", settled]], mutations: 1 },
    });
  });

  test.each([
    ["whose port is lost after the hand-over", "pipeLost"],
    ["whose answer comes from another document", { extension: { ...answeredHere, status: 201, document: "m" } }],
    ["that is answered as a preparation", { extension: { kind: "ready", document: "l" } }],
  ] satisfies ReadonlyArray<[string, Answer]>)("a write %s stays unknown, and the same intent id sends nothing more", async (_, answer) => {
    const { first, later, claims, mutations } = await dispatched([...beforeWrite, signedInA, answer], sending, ["intent-1", "intent-1"]);
    expect({ first, later, claims, mutations }).toEqual({ first: unknown, later: [unknown, unknown], claims: [["dispatched", "maybe_committed"]], mutations: 1 });
  });

  test("a port that never answers ends a read and leaves a write unknown five seconds after the time limit", async () => {
    const limited = { bound: (double: Double, proof: ProbeRole) => Effect.flatMap(pickedOn(double, proof, { timeLimit: 1_000 }), (executor) => withoutPick(executor, proof)), stall: 6_000 };
    const over = (answers: ReadonlyArray<Answer>, called: Called) => dispatchedOver([...answers, signedInA, "stalled"], called, probeAt(origin), false, Number.POSITIVE_INFINITY, [], 1, limited);
    const [read, write] = await Promise.all([over([], reading), over(beforeWrite, sending)]);
    expect({ read: { first: read.first, claims: read.claims }, write: { first: write.first, claims: write.claims } }).toEqual({
      read: { first: away, claims: [["settled", "rejected"]] },
      write: { first: unknown, claims: [["dispatched", "maybe_committed"]] },
    });
  });

  test("a port that has ended gets no message, not even for a read that the pick could answer", async () => {
    const observed = await runAt(
      Effect.gen(function* () {
        const double = yield* doubled([]);
        const port = { ...double.port, ended: Effect.void };
        const probe = probeAt(origin);
        const results = yield* Effect.forEach([conversation, probe.request()], (request) => Effect.flatMap(pickedOn({ port }, probe), (executor) => Effect.map(Effect.exit(executor.read(request)), ended)));
        return { results, sent: double.sent.length };
      }),
    );
    expect(observed).toEqual({ results: ["SessionChanged", "SessionChanged"], sent: 0 });
  });
});

describe("what the extension is asked for", () => {
  const callsOf = (answers: ReadonlyArray<Answer>, requests: ReadonlyArray<SessionRequest>) =>
    runAt(
      Effect.gen(function* () {
        const double = yield* doubled(answers);
        const executor = yield* pickedOn(double, probeAt(origin));
        const heard: Array<number> = [];
        const sent = yield* Effect.forEach(requests, (request) => {
          const before = double.calls.length;
          return Effect.as(executor.read({ ...request, heard: ({ status }) => Effect.sync(() => void heard.push(status)) }), before).pipe(Effect.map(() => double.calls.slice(before).map(({ url }) => new URL(url).pathname)));
        });
        return { sent, heard, calls: double.calls };
      }),
    );

  const messages = "/api/conversations/c-1/messages";
  const named = reply(200, { account: { id: "a" } });

  test("the proof of the pick serves the first request alone, and every later one sends its own proof", async () => {
    const probe = probeAt(origin).request();
    const [operations, probes] = await Promise.all([callsOf([named, signedInA, named], [conversation, conversation]), callsOf([signedInA], [probe, probe])]);
    expect({ operations: operations.sent, probes: probes.sent }).toEqual({ operations: [[messages], ["/session", messages]], probes: [[], ["/session"]] });
  });

  test("each reply is heard, the proofs before and after a read included", async () => {
    const { heard } = await callsOf([named, signedInA, reply(204, ""), signedInA], [conversation, bare]);
    expect(heard).toEqual([200, 200, 204, 200]);
  });

  test("the first probe names no document, and every request after it names the document that answered", async () => {
    const observed = await runAt(
      Effect.gen(function* () {
        const double = yield* doubled([signedInA, named, signedInA, reply(200, {}), signedInA]);
        const line = yield* openExtensionLine(double.port);
        const proof = probeAt(origin);
        const picked = yield* line.probe({ account, origin, proof }, {});
        const executor = line.bind({ account, identity: { _tag: "Subject", subject: "a" }, origin, proof, picked });
        yield* executor.read(conversation);
        yield* executor.read(bare);
        return { proof: picked.proof, documents: double.calls.map(({ document }) => document) };
      }),
    );
    expect(observed).toEqual({ proof: expect.objectContaining({ _tag: "Subject", subject: "a" }), documents: [undefined, "l", "l", "l", "l"] });
  });

  test("a body without a content type goes out as plain text, as fetch sends a string, and a named one stays", async () => {
    const post: SessionRequest = { ...conversation, method: "POST", body: "é€" };
    const { calls } = await callsOf([named, signedInA, named], [post, { ...post, headers: { "content-type": "application/json" } }]);
    expect(calls.filter(({ method }) => method === "POST").map(({ headers, body }) => ({ headers, body }))).toEqual([
      { headers: { "Content-Type": "text/plain;charset=UTF-8" }, body: "w6nigqw=" },
      { headers: { "content-type": "application/json" }, body: "w6nigqw=" },
    ]);
  });

  test("a body of 8,388,608 bytes arrives whole, and one byte more sends nothing", async () => {
    const whole = `${"€".repeat(2_796_202)}é`;
    const over = `${whole}a`;
    const conditioned: SessionRequest = { ...bare, method: "POST", subject: { provider: "the site applies a write only for the account the request names", mismatch: 412 } };
    const observed = await runAt(
      Effect.gen(function* () {
        const double = yield* doubled([reply(201, {})]);
        const executor = yield* pickedOn(double, probeAt(origin));
        const refused = yield* Effect.forEach(["prepare", "read", "write"] as const, (effect) => Effect.map(Effect.exit(Effect.asVoid(executor[effect]({ ...conditioned, body: over }))), ended));
        const early = double.calls.length;
        yield* executor.write({ ...conditioned, body: whole });
        const [arrived] = double.calls;
        const bytes = Uint8Array.fromBase64(arrived?.body ?? "");
        return { refused, early, size: bytes.byteLength, equal: new TextDecoder().decode(bytes) === whole };
      }),
    );
    expect(observed).toEqual({ refused: ["CeilingReached", "CeilingReached", "CeilingReached"], early: 0, size: maxBodyBytes, equal: true });
  });
});

describe("the 72 places of a connection", () => {
  test("a request its caller gave up keeps its place, and the 73rd goes out after one answer", async () => {
    const observed = await runAt(
      Effect.gen(function* () {
        const { open, read, sent, answerFirst } = yield* fullLine;
        yield* Effect.forEach(open.slice(-3), Fiber.interrupt);
        const last = yield* read();
        const waiting = sent();
        yield* answerFirst;
        const after = sent();
        yield* Fiber.interrupt(last);
        return { waiting, after };
      }),
    );
    expect(observed).toEqual({ waiting: 72, after: 73 });
  });

  test("a place whose request gets no answer is free five seconds after the deadline", async () => {
    const observed = await runAt(
      Effect.gen(function* () {
        const { read, sent } = yield* fullLine;
        yield* advance(10_000);
        const last = yield* read();
        yield* advance(54_999);
        yield* settles;
        const before = sent();
        yield* advance(1);
        yield* settles;
        const after = sent();
        yield* Fiber.interrupt(last);
        return { before, after };
      }),
    );
    expect(observed).toEqual({ before: 72, after: 73 });
  });

  test("a request that is paused, outlasts its deadline or loses its caller in the line sends nothing and leaves the place to the next one, and the deadline ends it there", async () => {
    const observed = await runAt(
      Effect.gen(function* () {
        const inLine = (leaves: "paused" | "deadline" | "caller") =>
          Effect.gen(function* () {
            const { read, sent, answerFirst } = yield* fullLine;
            let paused = false;
            const waiting = yield* read({ ...conversation, unpaused: Effect.suspend(() => (paused ? Effect.fail(new AccountPaused({ account })) : Effect.void)) });
            if (leaves === "paused") paused = true;
            if (leaves === "deadline") yield* advance(60_000);
            if (leaves === "caller") yield* Fiber.interrupt(waiting);
            const early = yield* Effect.sync(() => waiting.pollUnsafe() !== undefined);
            yield* answerFirst;
            const result = leaves === "caller" ? "gone" : ended(yield* Fiber.join(waiting));
            const afterAnswer = sent();
            const next = yield* read();
            const withNext = sent();
            yield* Fiber.interrupt(next);
            return { early, result, afterAnswer, withNext };
          });
        return { paused: yield* inLine("paused"), deadline: yield* inLine("deadline"), caller: yield* inLine("caller") };
      }),
    );
    const left = { afterAnswer: 72, withNext: 73 };
    expect(observed).toEqual({ paused: { early: false, result: "AccountPaused", ...left }, deadline: { early: true, result: "SessionChanged", ...left }, caller: { early: true, result: "gone", ...left } });
  });
});
