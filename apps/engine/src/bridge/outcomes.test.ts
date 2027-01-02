import { describe, expect, test } from "bun:test";
import { ChatError } from "@ownmcp.dev/bridge-sdk";
import { type WriteOutcome, WriteRequestId } from "@ownmcp.dev/bridge-sdk/post";
import { KeyUnread, WriterRetired } from "@ownmcp.dev/bridge-sdk/session-store";
import type { ToolResultError } from "@ownmcp.dev/contracts/errors";
import { type ExecutorFailure, fixedLease, type Host, ProofFailed, Rejected } from "@ownmcp.dev/core/executor";
import { Admitted } from "@ownmcp.dev/core/journal";
import { DateTime, Duration, Effect, Option, Result } from "effect";
import { account, kitOf, readOf, roleOf, steps } from "../../../../packages/core/test/provider.ts";
import { session } from "../../../../packages/core/test/dispatch.ts";
import { start, withJournal } from "../../../../packages/core/test/journal-store.ts";
import { executorOf, running, scratch, sessionOver } from "../../test/bridge/kernel.ts";
import { type Health, type Heard, readFailureOf, Written, writtenOf } from "./outcomes.ts";

const text = { text: "read" };

const { creating, operationOf, reading } = kitOf("host");

const called = { operation: steps.create, account, now: start };

const second = 1_000;

const until = (at: number, untilOrigin: "core" | "provider") => ({ until: DateTime.makeUnsafe(at), untilOrigin });

const answeredBy = (host: Partial<Host>, effect: "read" | "write", wanted: Effect.Effect<boolean> = Effect.succeed(true)) =>
  scratch((file) =>
    running(
      withJournal(
        file,
        (journal) =>
          Effect.scoped(
            Effect.gen(function* () {
              const operation = effect === "read" ? readOf(() => Effect.map(reading(steps.poll), (value) => ({ value })), [roleOf("operation", steps.poll, "call")], { requests: 0, calls: 1, operations: { [steps.poll]: 1 } }) : { ...operationOf((_, handoff) => handoff(creating)), output: Written };
              const call = yield* sessionOver(journal, fixedLease(executorOf({ read: () => Effect.succeed(text), write: () => Effect.succeed(text), ...host })), () => operation, { ...session, wanted });
              const answer = yield* call(effect === "read" ? "conversation_read" : "message_send", { text: "hello" });
              const [claim] = yield* journal.claims;
              const attempt = Option.getOrThrow(yield* journal.attemptOf(claim?.id ?? ""));
              return { answer: Result.isSuccess(answer) ? { value: answer.success.value } : { error: answer.failure }, state: attempt.state };
            }),
          ),
        { generation: "fresh" },
      ),
    ),
  );

const failing = (failure: ExecutorFailure) => answeredBy({ read: () => Effect.fail(failure) }, "read");

test.each(["SignedOut", "RequestDenied"] as const)("the kernel answers a host's read whose proof is a rejection with %s", async (error) => {
  const { answer } = await failing(new ProofFailed({ failure: new Rejected({ operation: steps.poll, error }) }));
  expect(answer).toEqual({ error: { _tag: error, ...(error === "SignedOut" ? { account } : {}) } });
});

const errorOf = (reason: ChatError.ChatErrorReason) => new ChatError.ChatError({ platform: "invented", op: "history", reason });

const signedOut: ToolResultError = { _tag: "SignedOut", account };
const denied: ToolResultError = { _tag: "RequestDenied" };
const offline: ToolResultError = { _tag: "NetworkUnavailable" };
const changed: ToolResultError = { _tag: "UpstreamChanged" };
const unavailable: ToolResultError = { _tag: "SessionUnavailable" };

const reads: ReadonlyArray<readonly [string, unknown, ToolResultError]> = [
  ["Unauthenticated", errorOf(new ChatError.Unauthenticated({})), signedOut],
  ["RateLimited", errorOf(new ChatError.RateLimited({ retryAfter: Duration.seconds(30) })), { _tag: "Cooldown", ...until(start + 30 * second, "provider") }],
  ["Forbidden", errorOf(new ChatError.Forbidden({})), denied],
  ["NotFound", errorOf(new ChatError.NotFound({})), denied],
  ["InvalidRequest", errorOf(new ChatError.InvalidRequest({})), denied],
  ["TooLarge", errorOf(new ChatError.TooLarge({})), denied],
  ["Unsupported", errorOf(new ChatError.Unsupported({ capability: "history" })), denied],
  ["NoAdapter", errorOf(new ChatError.NoAdapter({})), denied],
  ["Transport", errorOf(new ChatError.Transport({ retry: "retry" })), offline],
  ["PlatformUnavailable", errorOf(new ChatError.PlatformUnavailable({ retry: "retry" })), offline],
  ["InvalidResponse", errorOf(new ChatError.InvalidResponse({})), changed],
  ["Unknown", errorOf(new ChatError.Unknown({})), changed],
  ["a defect", new Error("broken"), changed],
  ["WriterRetired", new WriterRetired(), unavailable],
  ["KeyUnread", new KeyUnread({ key: "session" }), unavailable],
];

test.each(reads)("a read that a bridge ends with %s", async (_, error, expected) => {
  const { answer } = await failing(readFailureOf(error, { ...called, operation: steps.poll }));
  expect(answer).toEqual({ error: expected });
});

const quiet: Heard = { before: undefined, after: undefined };

const health = (state: Health["state"], at?: number): Health => ({ _tag: "Health", state, ...(at === undefined ? {} : { until: DateTime.makeUnsafe(at) }) });

const ending = (outcomeOf: (request: WriteRequestId) => unknown, heard: Heard = quiet) =>
  answeredBy({ write: () => Effect.flatMap(Admitted, ({ claim }) => Effect.fromResult(writtenOf(outcomeOf(WriteRequestId.make(claim)), claim, called, heard))) }, "write");

test("a call cancelled right after its hand-over does not reach the bridge", async () => {
  const asked = [true];
  let calls = 0;
  const { answer, state } = await answeredBy({ write: () => Effect.sync(() => ({ calls: (calls += 1) })) }, "write", Effect.sync(() => asked.shift() ?? false));
  expect({ answer, state, calls }).toEqual({ answer: { error: { _tag: "CallerLeft" } }, state: "rejected", calls: 0 });
});

const rejecting = (reason: ChatError.ChatErrorReason) => (request: WriteRequestId): WriteOutcome => ({ _tag: "Rejected", request, reason });

const refused = (error: ToolResultError) => ({ answer: { error }, state: "rejected" }) as const;

const unknown = { answer: { error: { _tag: "OutcomeUnknown" } }, state: "maybe_committed" } as const;

const waiting = (at: number, origin: "core" | "provider") => refused({ _tag: "Cooldown", ...until(at, origin), attempted: true });

const writes: ReadonlyArray<readonly [string, (request: WriteRequestId) => unknown, { readonly answer: { readonly error: ToolResultError }; readonly state: string }]> = [
  ["Unauthenticated", rejecting(new ChatError.Unauthenticated({})), refused(signedOut)],
  ["RateLimited", rejecting(new ChatError.RateLimited({ retryAfter: Duration.seconds(30) })), waiting(start + 30 * second, "provider")],
  ["Forbidden", rejecting(new ChatError.Forbidden({})), refused(denied)],
  ["NotFound", rejecting(new ChatError.NotFound({})), refused(denied)],
  ["InvalidRequest", rejecting(new ChatError.InvalidRequest({})), refused(denied)],
  ["TooLarge", rejecting(new ChatError.TooLarge({})), refused(denied)],
  ["Unsupported", rejecting(new ChatError.Unsupported({ capability: "files" })), refused(denied)],
  ["NoAdapter", rejecting(new ChatError.NoAdapter({})), refused(denied)],
  ["Transport for a request that never left", rejecting(new ChatError.Transport({ retry: "retry" })), refused(denied)],
  ["Transport that would fail again", rejecting(new ChatError.Transport({ retry: "denied" })), unknown],
  ["Transport without an answer", rejecting(new ChatError.Transport({ retry: "uncertain" })), unknown],
  ["PlatformUnavailable with the retry value of a read", rejecting(new ChatError.PlatformUnavailable({ retry: "retry" })), unknown],
  ["PlatformUnavailable that would come again", rejecting(new ChatError.PlatformUnavailable({ retry: "denied" })), unknown],
  ["PlatformUnavailable after a write", rejecting(new ChatError.PlatformUnavailable({ retry: "uncertain" })), unknown],
  ["InvalidResponse", rejecting(new ChatError.InvalidResponse({})), unknown],
  ["Unknown as the reason", rejecting(new ChatError.Unknown({})), unknown],
  ["Unknown as the outcome", (request) => ({ _tag: "Unknown", request }), unknown],
  ["the refusal of another write", () => ({ _tag: "Rejected", request: "another", reason: new ChatError.Forbidden({}) }), unknown],
  ["the receipt of another write", () => ({ _tag: "Submitted", request: "another" }), unknown],
  ["a refusal without a reason", (request) => ({ _tag: "Rejected", request }), unknown],
  ["a refusal whose reason only carries the name of one", (request) => ({ _tag: "Rejected", request, reason: { _tag: "Forbidden" } }), unknown],
  ["a receipt with an empty reference", (request) => ({ _tag: "Submitted", request, reference: "" }), unknown],
  ["nothing", () => undefined, unknown],
];

describe("a write that a bridge ends with", () => {
  test.each(writes)("%s", async (_, outcomeOf, expected) => {
    expect<unknown>(await ending(outcomeOf)).toEqual(expected);
  });

  test.each([{}, { reference: "m-1" }])("a receipt gives its request and the reference it holds: %j", async (reference) => {
    let sent = "";
    const { answer, state } = await ending((request) => ((sent = request), { _tag: "Submitted", request, ...reference }));
    expect({ answer, state }).toEqual({ answer: { value: { request: sent, ...reference } }, state: "committed" });
  });
});

describe("a write without a known end while the platform paused the account", () => {
  const cooldownAfter = (heard: Heard) => Result.match(writtenOf({ _tag: "Unknown", request: "one" }, "one", called, heard), { onSuccess: () => undefined, onFailure: (failure) => failure });

  test("stays unknown and holds back the next call until the time that the platform names", async () => {
    const heard = { before: health("ready"), after: health("rate_limited", start + 90 * second) };
    expect(await ending((request) => ({ _tag: "Unknown", request }), heard)).toEqual(unknown);
    expect(cooldownAfter(heard)).toMatchObject({ _tag: "Throttled", zeroEffect: false, until: start + 90 * second, untilOrigin: "provider" });
  });

  test("counts a pause only when it began during the call", () => {
    const paused = health("rate_limited", start + 90 * second);
    expect(cooldownAfter({ before: paused, after: health("rate_limited", start + 90 * second) })).toMatchObject({ _tag: "ReplyLost" });
    expect(cooldownAfter({ before: paused, after: health("rate_limited", start + 95 * second) })).toMatchObject({ _tag: "Throttled", until: start + 95 * second });
    expect(cooldownAfter({ before: undefined, after: health("disconnected") })).toMatchObject({ _tag: "ReplyLost" });
  });
});

describe("the length of a wait", () => {
  const day = 86_400 * second;
  const lengths: ReadonlyArray<readonly [string, Duration.Duration | undefined, number, "core" | "provider"]> = [
    ["no time", undefined, 60 * second, "core"],
    ["zero seconds", Duration.zero, 60 * second, "core"],
    ["ten years", Duration.days(3_650), day, "provider"],
    ["an endless time", Duration.infinity, day, "provider"],
  ];

  test.each(lengths)("a platform that names %s", async (_, retryAfter, length, origin) => {
    const reason = new ChatError.RateLimited(retryAfter === undefined ? {} : { retryAfter });
    const { answer } = await failing(readFailureOf(errorOf(reason), { ...called, operation: steps.poll }));
    expect(answer).toEqual({ error: { _tag: "Cooldown", ...until(start + length, origin) } });
    expect<unknown>(await ending(rejecting(reason))).toEqual(waiting(start + length, origin));
  });

  test("a pause that the connection reports without a time, and one of ten years", () => {
    const lasting = (paused: Health) => Result.match(writtenOf(undefined, "one", called, { before: undefined, after: paused }), { onSuccess: () => undefined, onFailure: (failure) => failure });
    expect(lasting(health("rate_limited"))).toMatchObject({ until: start + 60 * second, untilOrigin: "core" });
    expect(lasting(health("rate_limited", start + 3_650 * day))).toMatchObject({ until: start + day, untilOrigin: "provider" });
  });
});
