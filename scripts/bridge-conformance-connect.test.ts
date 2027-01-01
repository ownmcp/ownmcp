import { describe, expect, test } from "bun:test";
import { Deferred, Duration, Effect, Queue, Stream } from "effect";
import { engineWith, firstOf } from "../apps/engine/test/bridge/harness.ts";
import { chatBridge } from "../fixtures/chat/bridge.ts";
import defaultCandidate from "../fixtures/chat/candidate.ts";
import type { Candidate } from "../fixtures/chat/case.ts";
import type { BridgeEvent, Connection } from "../packages/bridge-sdk/connect.ts";
import { PersonId } from "../packages/bridge-sdk/identity.ts";
import type { Bridge } from "../packages/bridge-sdk/index.ts";
import { probeReport } from "./bridge-conformance.ts";
import { connectProbes } from "./bridge-conformance-connect.ts";

const [confirmation, outage] = ["confirmation-after-connect", "connect-while-the-provider-is-away"] as const;

const connecting = (connect: Bridge["connect"]): Candidate => ({ ...defaultCandidate, bridge: { ...chatBridge, connect } });

const reportOf = (candidate: Candidate, name?: string) =>
  Effect.runPromise(probeReport(candidate, "linked", { longest: Duration.seconds(8) }, connectProbes.filter((probe) => name === undefined || probe.name === name)));

const failing = (name: string, problem: string) => ({ lines: [`FAIL Every platform, route linked, probe ${name}: ${problem}`], failures: 1 });

const leaving = (name: string, why: string) => ({ lines: [`not declared: Every platform, route linked, probe ${name}: ${why}`], failures: 0 });

const right = { lines: [], failures: 0 };

const reading = (ends: (ready: Effect.Effect<void>) => Effect.Effect<void>) =>
  connecting((host, checkpoints) =>
    Effect.gen(function* () {
      const connection = yield* chatBridge.connect(host, checkpoints);
      const read = yield* Queue.unbounded<BridgeEvent>();
      const ready = yield* Deferred.make<void>();
      yield* connection.events.pipe(
        Stream.filter((event) => event._tag !== "Health" || event.state !== "disconnected"),
        Stream.runForEach((event) => Effect.andThen(Queue.offer(read, event), event._tag === "Health" ? Deferred.succeed(ready, undefined) : Effect.void)),
        Effect.orDie,
        Effect.forkScoped,
      );
      yield* ends(Deferred.await(ready));
      return { ...connection, events: Stream.fromQueue(read) };
    }),
  );

const reporting = (change: (events: Connection["events"]) => Connection["events"]) => connecting((host, checkpoints) => Effect.map(chatBridge.connect(host, checkpoints), (connection) => ({ ...connection, events: change(connection.events) })));

const isAway = (event: BridgeEvent) => event._tag === "Health" && event.state === "disconnected";

describe.concurrent("the begin of a connection", () => {
  test("is right with the invented bridge", async () => {
    expect(await reportOf(defaultCandidate)).toEqual(right);
  });

  test("fails with a confirmation before connect has returned", async () => {
    expect(await reportOf(reading((ready) => Effect.andThen(ready, Effect.sleep("200 millis"))), confirmation)).toEqual(failing(confirmation, "a message that waits for the connection: the bridge confirmed 1 times before connect had returned, and only 0 is right"));
  });

  test("proves nothing about a bridge without messages", async () => {
    const { capabilities } = chatBridge;
    const without = { ...defaultCandidate, bridge: { ...chatBridge, capabilities: { ...capabilities, deliveries: [] } } };
    expect(await reportOf(without, confirmation)).toEqual(leaving(confirmation, "capabilities.json leaves out MessageCreated"));
  });

  test("passes with a bridge whose connect waits for its provider", async () => {
    expect(await reportOf(reading((ready) => ready), outage)).toEqual(right);
  });

  test("passes with a bridge that joins two ids of the account before it is ready", async () => {
    const alias: BridgeEvent = { _tag: "AliasFound", alias: { kind: "person", from: PersonId.make("hidden-1"), to: PersonId.make("person-1"), evidence: "session" } };
    const joining = reporting((events) => Stream.flatMap(events, (event) => Stream.fromIterable(event._tag === "Health" && event.state === "ready" ? [alias, event] : [event])));
    expect(await reportOf(joining)).toEqual(right);
  });

  test.each([
    ["nothing", reporting((events) => Stream.filter(events, (event) => !isAway(event)))],
    ["ready", reporting((events) => Stream.map(events, (event) => (isAway(event) ? { _tag: "Health", state: "ready" } : event)))],
  ])("fails with %s from a bridge whose connect returned while the provider was away", async (state, candidate) => {
    expect(await reportOf(candidate, outage)).toEqual(failing(outage, `connect while the provider is away: connect returned, and the bridge reported ${state}, and only disconnected is right`));
  });
});

test("the invented bridge opens its connection only when its events are read", async () => {
  const seen = await Effect.runPromise(
    Effect.gen(function* () {
      const stage = yield* defaultCandidate.stage({ self: "person-1", starts: "linked", route: "linked" });
      const reads = yield* Deferred.make<void>();
      const { bridge } = reporting((events) => Stream.unwrap(Effect.as(Deferred.await(reads), events)));
      const engine = yield* engineWith({ bridge, account: "account-1", route: "linked", reach: stage.reach, session: stage.session });
      yield* engine.connect;
      yield* Effect.sleep("200 millis");
      const before = { open: stage.open(), calls: stage.calls() };
      yield* Deferred.succeed(reads, undefined);
      const states = [yield* Queue.take(engine.events), yield* firstOf(engine)].map((event) => ("json" in event ? event.json : event));
      return { before, states, open: stage.open() };
    }).pipe(Effect.scoped),
  );
  expect(seen).toEqual({ before: { open: 0, calls: 0 }, states: [{ _tag: "Health", state: "disconnected" }, { _tag: "Health", state: "ready" }], open: 1 });
});
