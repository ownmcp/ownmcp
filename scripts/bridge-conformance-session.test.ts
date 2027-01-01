import { describe, expect, test } from "bun:test";
import { Deferred, Duration, Effect, Semaphore, Stream } from "effect";
import { chatBridge } from "../fixtures/chat/bridge.ts";
import defaultCandidate from "../fixtures/chat/candidate.ts";
import type { Candidate } from "../fixtures/chat/case.ts";
import type { BridgeEvent, Connection } from "../packages/bridge-sdk/connect.ts";
import { type Bridge, ChatError, type Host } from "../packages/bridge-sdk/index.ts";
import type { WriteOutcome } from "../packages/bridge-sdk/post.ts";
import { probeReport } from "./bridge-conformance.ts";
import { sessionProbes } from "./bridge-conformance-session.ts";
import { withinTurns } from "../fixtures/chat/time.ts";

const longest = Duration.seconds(8);

const places = Semaphore.makeUnsafe(16);

const candidateWith = (parts: Partial<Bridge>): Candidate => ({ ...defaultCandidate, bridge: { ...chatBridge, ...parts } });

const reportOf = (candidate: Candidate, ...names: ReadonlyArray<string>) =>
  Effect.runPromise(Semaphore.withPermit(places, probeReport(candidate, "linked", { longest }, names.length === 0 ? sessionProbes : sessionProbes.filter(({ name }) => names.includes(name)))));

const right = { lines: [], failures: 0 };

const refusals = sessionProbes.map(({ name }) => name).filter((name) => name.startsWith("refused-session-and-"));

const labelled = (name: string) => `Every platform, route linked, probe ${name}`;

const isRenewal = (address: string | URL | Request) => String(address).endsWith("/renew");

const fetching = (change: (fetch: Host["fetch"]) => Host["fetch"]) => candidateWith({ connect: (host, checkpoints) => chatBridge.connect({ ...host, fetch: change(host.fetch) }, checkpoints) });

const slow = candidateWith({ connect: (host, checkpoints) => Effect.andThen(Effect.addFinalizer(() => withinTurns(Effect.never, Duration.seconds(12))), chatBridge.connect(host, checkpoints)) });

const alone = fetching((fetch) => async (address, options = {}) => {
  const response = await fetch(address, options);
  if (response.status !== 401 || isRenewal(address)) return response;
  const renewal = await fetch("https://chat.invented.example/renew", { method: "POST", headers: { authorization: "token-1" }, body: JSON.stringify({ token: "token-1" }) });
  return renewal.ok ? fetch(address, { ...options, headers: { authorization: "token-2" } }) : response;
});

const tied = candidateWith({
  connect: (host, checkpoints) => {
    const interrupted = new AbortController();
    const fetch: Host["fetch"] = (address, options = {}) => host.fetch(address, isRenewal(address) ? { ...options, signal: interrupted.signal } : options);
    return Effect.map(chatBridge.connect({ ...host, fetch }, checkpoints), ({ history, ...connection }): Connection => ({ ...connection, ...(history === undefined ? {} : { history: (request) => Effect.onInterrupt(history(request), () => Effect.sync(() => interrupted.abort())) }) }));
  },
});

const hanging = fetching((fetch) => async (address, options) => {
  const response = await fetch(address, options);
  return isRenewal(address) ? new Promise<Response>(() => undefined) : response;
});

const unannounced: Candidate = {
  ...defaultCandidate,
  stage: (options) => Effect.map(defaultCandidate.stage(options), (stage) => ({ ...stage, play: (happening) => stage.play(happening._tag === "TokenEnds" ? { ...happening, unsaid: true } : happening) })),
};

const withoutARepetition = (given: Partial<Bridge>, change: (outcome: WriteOutcome) => WriteOutcome = (outcome) => outcome) =>
  candidateWith({
    ...given,
    connect: (host, checkpoints) => {
      const refused = new Set<string>();
      const fetch: Host["fetch"] = async (address, options = {}) => {
        const call = `${String(address)} ${String(options.body)}`;
        if (refused.delete(call)) return new Response("", { status: 401 });
        const response = await host.fetch(address, options);
        if (response.status === 401 && !isRenewal(address)) refused.add(call);
        return response;
      };
      return Effect.map(chatBridge.connect({ ...host, fetch }, checkpoints), ({ post, ...connection }): Connection => ({
        ...connection,
        events: Stream.filter(connection.events, (event) => event._tag !== "Health" || event.state !== "signed_out"),
        ...(post === undefined ? {} : { post: (request) => Effect.map(post(request), change) }),
      }));
    },
  });

const neverRepeats = withoutARepetition({});

const { capabilities } = chatBridge;

const writesOnce = withoutARepetition({ capabilities: { ...capabilities, descriptor: { ...capabilities.descriptor, capabilities: capabilities.descriptor.capabilities.filter((operation) => operation === "post" || operation === "edit" || operation === "delete") } } }, (outcome) =>
  outcome._tag === "Rejected" && outcome.reason._tag === "Unauthenticated" ? { _tag: "Unknown", request: outcome.request } : outcome,
);

const [atTheEnd, twoCalls, oneCall] = ["end-during-a-renewal", "two-calls-during-a-renewal", "interrupted-call-during-a-renewal"] as const;

const both = "two calls at once with an old token";

const interruption = "an interruption of the only call during a renewal";

describe.concurrent("the end of a session", () => {
  test("is right in the invented bridge", async () => {
    expect(await reportOf(defaultCandidate)).toEqual(right);
  });

  test("fails for each call after which the bridge stays ready", async () => {
    const calm = candidateWith({ connect: (host, checkpoints) => Effect.map(chatBridge.connect(host, checkpoints), (connection) => ({ ...connection, events: Stream.filter(connection.events, (event) => event._tag !== "Health" || event.state !== "signed_out") })) });
    expect(refusals).toHaveLength(9);
    expect(await reportOf(calm, ...refusals)).toEqual({ lines: refusals.map((name) => `FAIL ${labelled(name)}: the provider refused a call with the saved session after a lost renewal, and the bridge did not report signed_out within 8 s`), failures: 9 });
  });

  test("fails for a bridge that reports it during a renewal that gives a new token", async () => {
    const early = candidateWith({
      connect: (host, checkpoints) =>
        Effect.gen(function* () {
          const { history, ...connection } = yield* chatBridge.connect(host, checkpoints);
          const ended = yield* Deferred.make<void>();
          return {
            ...connection,
            events: Stream.merge(connection.events, Stream.map(Stream.fromEffect(Deferred.await(ended)), (): BridgeEvent => ({ _tag: "Health", state: "signed_out" }))),
            ...(history === undefined ? {} : { history: (request) => Effect.onInterrupt(history(request), () => Deferred.succeed(ended, undefined)) }),
          } satisfies Connection;
        }),
    });
    expect(await reportOf(early, oneCall)).toEqual({ lines: [`FAIL ${labelled(oneCall)}: ${interruption}: the bridge reported signed_out, and the provider gave a new token`], failures: 1 });
  });

  test("fails for a bridge that asks for a second renewal after the refusal", async () => {
    const name = "refused-session-and-thread";
    const eager = candidateWith({
      connect: (host, checkpoints) =>
        chatBridge.connect(
          {
            ...host,
            fetch: async (address, options = {}) => {
              const response = await host.fetch(address, options);
              if (response.status === 401 && !isRenewal(address)) await host.fetch("https://chat.invented.example/renew", { method: "POST", headers: { authorization: "token-1" }, body: JSON.stringify({ token: "token-1" }) });
              return response;
            },
          },
          checkpoints,
        ),
    });
    expect(await reportOf(eager, name)).toEqual({ lines: [`FAIL ${labelled(name)}: the bridge renewed 2 times after a lost renewal, and the mark allows no repetition`], failures: 1 });
  });

  test("fails for a bridge whose end interrupts a renewal", async () => {
    const name = "end-during-a-renewal";
    const hasty = candidateWith({
      connect: (host, checkpoints) => {
        const ending = new AbortController();
        const fetch: typeof host.fetch = (address, options = {}) => host.fetch(address, isRenewal(address) ? { ...options, signal: ending.signal } : options);
        return Effect.tap(chatBridge.connect({ ...host, fetch }, checkpoints), () => Effect.addFinalizer(() => Effect.sync(() => ending.abort())));
      },
    });
    expect(await reportOf(hasty, name)).toEqual({ lines: [`FAIL ${labelled(name)}: the bridge reported signed_out after an end during a renewal, and only ready with the new token is right`], failures: 1 });
  });

  test("is right in a process that stands still for 3 s during the renewal", async () => {
    const standing = candidateWith({ connect: (host, checkpoints) => Effect.tap(chatBridge.connect(host, checkpoints), () => Effect.addFinalizer(() => Effect.sync(() => void setTimeout(() => Bun.sleepSync(3_200), 0)))) });
    expect(await reportOf(standing, atTheEnd)).toEqual(right);
  });

  test("fails for a bridge whose end takes 12 s", async () => {
    expect(await reportOf(slow, atTheEnd)).toEqual({ lines: [`FAIL ${labelled(atTheEnd)}: an end during a renewal: the connection did not end within 10 s`], failures: 1 });
  });

  test("fails for a bridge whose calls each ask for a renewal", async () => {
    expect(await reportOf(alone, twoCalls)).toEqual({
      lines: ["1 of them answered, and only 2 is right", "the bridge renewed 4 times, and only 1 is right", "the bridge reported signed_out, and the provider gave a new token"].map((problem) => `FAIL ${labelled(twoCalls)}: ${both}: ${problem}`),
      failures: 3,
    });
  });

  test("fails for a bridge whose renewal ends with the call that asked for it", async () => {
    expect(await reportOf(tied, oneCall)).toEqual({ lines: [`FAIL ${labelled(oneCall)}: ${interruption}: the next call has no answer with the new token`], failures: 1 });
  });

  test.each([
    ["repeats no refused call", neverRepeats],
    ["only writes, and answers Unknown to a refused write", writesOnce],
  ])("passes a bridge that shares its renewal and %s", async (_, candidate) => {
    expect(await reportOf(candidate, twoCalls, oneCall)).toEqual(right);
  });

  test("names TokenEnds for a bridge that never takes it", async () => {
    const name = "refused-session-and-thread";
    expect(await reportOf(hanging, name)).toEqual({ lines: [`FAIL ${labelled(name)}: the bridge did not take TokenEnds within 8 s`], failures: 1 });
  });

  test("names each probe that saw no renewal", async () => {
    expect(await reportOf(unannounced)).toEqual({ lines: [atTheEnd, ...refusals].map((name) => `not declared: ${labelled(name)}: the bridge asked for no renewal after TokenEnds`), failures: 0 });
  });

  test("passes a bridge whose calls need no token of their own", async () => {
    const steady = candidateWith({
      connect: (host, checkpoints) =>
        chatBridge.connect(
          {
            ...host,
            fetch: async (address, options = {}) => {
              const response = await host.fetch(address, options);
              return response.status === 401 && !isRenewal(address) ? host.fetch(address, { ...options, headers: { authorization: "token-2" } }) : response;
            },
          },
          checkpoints,
        ),
    });
    expect(await reportOf(steady, ...refusals)).toEqual(right);
  });

  test("names a call that the bridge refuses before the token ends", async () => {
    const name = "refused-session-and-edit";
    const lasting = candidateWith({ connect: (host, checkpoints) => Effect.map(chatBridge.connect(host, checkpoints), (connection) => ({ ...connection, edit: ({ id }) => Effect.succeed({ _tag: "Rejected", request: id, reason: new ChatError.Unsupported({ capability: "edit" }) }) })) });
    expect(await reportOf(lasting, name)).toEqual({ lines: [`not declared: ${labelled(name)}: the bridge refuses this edit before the token ends`], failures: 0 });
  });
});
