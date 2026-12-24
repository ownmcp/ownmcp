import { describe, expect, test } from "bun:test";
import { type AccountStore, localClients, type Registration, type Setup } from "@ownmcp/actions/clients";
import { Clock, Duration, Effect, Exit, Fiber, Option } from "effect";
import { TestClock } from "effect/testing";
import { decodeSupport, type Observation, observe, setupUntil, supportOf } from "./doctor.ts";
import { socketIn } from "./endpoint.ts";
import { EndpointAbsent, EndpointForeign, EndpointUnavailable, EndpointUnsafe } from "./errors.ts";

const target = socketIn("/nonexistent/ownmcp-doctor-test");

type Run = { readonly observation: Observation; readonly at: number; readonly reads: number };

const observed = (read: Effect.Effect<unknown, unknown>, resolved: Effect.Effect<typeof target, EndpointUnavailable | EndpointUnsafe> = Effect.succeed(target)) =>
  Effect.gen(function* () {
    let reads = 0;
    const fiber = yield* Effect.forkChild(
      Effect.flatMap(
        observe(resolved, () => Effect.andThen(Effect.sync(() => void (reads += 1)), read)),
        (observation) => Effect.map(Clock.currentTimeMillis, (at) => ({ observation, at })),
      ),
    );
    for (let step = 0; step < 6_000 && fiber.pollUnsafe() === undefined; step += 1) {
      yield* Effect.yieldNow;
      yield* TestClock.adjust("1 millis");
    }
    const { observation, at } = yield* Fiber.join(fiber);
    return { observation, at, reads } satisfies Run;
  }).pipe(Effect.provide(TestClock.layer()), Effect.runPromise);

const reply = (version: string, after: Duration.Input) => Effect.delay(Effect.succeed({ version }), after);

describe("the bounded doctor read", () => {
  test("reports answering with the engine release for a valid reply 1 ms before the 5 s", async () => {
    const run = await observed(reply("0.1.0", "4999 millis"));
    expect({ engine: run.observation.engine, release: run.observation.engine === "answering" && run.observation.release, at: run.at }).toEqual({ engine: "answering", release: "0.1.0", at: 4_999 });
  });

  test("reports not answering for a valid reply at the 5 s", async () => {
    const run = await observed(reply("0.1.0", "5 seconds"));
    expect({ engine: run.observation.engine, at: run.at }).toEqual({ engine: "not_answering", at: 5_000 });
  });

  test("reports not answering at the 5 s for an engine that stays silent", async () => {
    const run = await observed(Effect.never);
    expect({ engine: run.observation.engine, at: run.at }).toEqual({ engine: "not_answering", at: 5_000 });
  });

  test("starts its 5 s after a resolution of 3 s, so a reply 2.5 s after it gets answering", async () => {
    const run = await observed(reply("0.1.0", "2500 millis"), Effect.delay(Effect.succeed(target), "3 seconds"));
    expect({ engine: run.observation.engine, at: run.at }).toEqual({ engine: "answering", at: 5_500 });
  });

  test("reports not answering for a reply with an invalid release, a malformed reply and a lost outcome", async () => {
    const runs = await Promise.all([reply("01.2.3", "0 millis"), reply("10000.0.0", "0 millis"), reply("1.2", "0 millis"), Effect.succeed({ release: "0.1.0" }), Effect.fail({ _tag: "OutcomeUnknown" })].map((read) => observed(read)));
    expect(runs.map((run) => run.observation.engine)).toEqual(["not_answering", "not_answering", "not_answering", "not_answering", "not_answering"]);
  });

  test("reports refused for an unsafe or a foreign endpoint at the dial, and not answering for an absent or a busy one", async () => {
    const runs = await Promise.all(
      [
        new EndpointUnsafe({ path: target.path, reason: "is not a socket" }),
        new EndpointForeign({ endpoint: target.path }),
        new EndpointAbsent({ endpoint: target.path }),
        new EndpointUnavailable({ endpoint: target.path, reason: "the pipe stayed busy for 2 s" }),
      ].map((error) => observed(Effect.fail(error))),
    );
    expect(runs.map(({ observation }) => [observation.engine, observation.engine === "answering" ? undefined : observation.cause])).toEqual([
      ["refused", "EndpointUnsafe"],
      ["refused", "EndpointForeign"],
      ["not_answering", undefined],
      ["not_answering", undefined],
    ]);
  });

  test("reports unknown for a failed resolution and refused for an unsafe runtime directory, before any read", async () => {
    const runs = await Promise.all(
      [new EndpointUnavailable({ endpoint: "the runtime directory of user 1000", reason: "the system bus is unavailable" }), new EndpointUnsafe({ path: "/run/user/1000", reason: "has mode 755, not 700" })].map((error) =>
        observed(reply("0.1.0", "0 millis"), Effect.fail(error)),
      ),
    );
    expect(runs.map(({ observation, at, reads }) => ({ engine: observation.engine, at, reads }))).toEqual([
      { engine: "unknown", at: 0, reads: 0 },
      { engine: "refused", at: 0, reads: 0 },
    ]);
  });

  test("reports unknown for a resolution that throws, before any read", async () => {
    const run = await observed(reply("0.1.0", "0 millis"), Effect.die(new Error("The token of the process is unreadable.")));
    expect({ engine: run.observation.engine, cause: run.observation.engine === "answering" ? undefined : run.observation.cause, reads: run.reads }).toEqual({ engine: "unknown", cause: "EndpointUnavailable", reads: 0 });
  });
});

describe("the doctor deadline on the live clock", () => {
  test("reports the failure of a resolution that outlasts its bound, and reads the engine after one that succeeds", async () => {
    const outlasting = <A>(result: Effect.Effect<A, EndpointUnavailable>) =>
      Effect.andThen(
        Effect.sync(() => Bun.sleepSync(700)),
        result,
      );
    const read = () => Effect.succeed({ version: "0.1.0" });
    const found = await Effect.runPromise(observe(outlasting(Effect.succeed(target)), read, Duration.millis(600)));
    const failed = await Effect.runPromise(observe(outlasting(Effect.fail(new EndpointUnavailable({ endpoint: "the runtime directory of user 1000", reason: "the system bus is unavailable" }))), read, Duration.millis(600)));
    expect({ found, failed }).toEqual({ found: { engine: "answering", release: "0.1.0" }, failed: { engine: "unknown", cause: "EndpointUnavailable" } });
  });

  test("reports not answering for a valid reply that arrives after its bound", async () => {
    const late = () => Effect.sync(() => (Bun.sleepSync(700), { version: "0.1.0" }));
    expect((await Effect.runPromise(observe(Effect.succeed(target), late, Duration.millis(600)))).engine).toBe("not_answering");
  });
});

const answering = { format: "ownmcp-support@1", doctor_version: "0.1.0", engine: "answering", engine_version: "0.1.0", managed_registration: "unknown", provider_session: "unknown", store: "unknown", relay_link: "unknown" };

const refused = { ...answering, engine: "refused", engine_version: null };

const decoded = async (input: unknown) => Exit.isSuccess(await Effect.runPromiseExit(decodeSupport(input)));

describe("the ownmcp-support@1 codec", () => {
  test("accepts an answering and a refused document", async () => {
    expect([await decoded(answering), await decoded(refused), await decoded({ ...answering, managed_registration: "valid", store: "key_missing", relay_link: "not_configured" })]).toEqual([true, true, true]);
  });

  test("rejects an extra key, a missing key, a release outside the grammar and every impossible state", async () => {
    const { relay_link: _, ...missing } = answering;
    const rejected = [
      { ...answering, endpoint: "/run/user/1000" },
      missing,
      { ...answering, engine_version: "1.02.3" },
      { ...answering, engine_version: null },
      { ...refused, engine_version: "0.1.0" },
      { ...refused, store: "ready" },
      { ...answering, engine: "not answering" },
      { ...answering, format: "ownmcp-support@2" },
    ];
    expect(await Promise.all(rejected.map(decoded))).toEqual(rejected.map(() => false));
  });
});

describe("the store state of the support document", () => {
  test("reads locked on darwin for an answering engine and stays unknown on linux, win32 and for an engine that does not answer", async () => {
    const answered: Observation = { engine: "answering", release: "0.1.0" };
    const silent: Observation = { engine: "not_answering" };
    const stores = await Promise.all(
      [
        { observation: answered, platform: "darwin" },
        { observation: answered, platform: "linux" },
        { observation: answered, platform: "win32" },
        { observation: silent, platform: "darwin" },
      ].map(({ observation, platform }) => Effect.runPromise(Effect.map(supportOf(observation, Option.none(), platform), ({ store }) => store))),
    );
    expect(stores).toEqual(["locked", "unknown", "unknown", "unknown"]);
  });
});

describe("the setup in the support document", () => {
  const step = { kind: "add" as const, key: "mcp_servers.ownmcp.args", entry: "secret-entry", after: "Start again." };
  const valid: Registration = { state: "valid", profile: "work" };
  const outdated: Registration = { state: "other_installation", profile: "work", step };
  const clientsWith = (...registrations: ReadonlyArray<Registration>): Setup["clients"] => registrations.map((registration, index) => ({ client: localClients[index]?.id ?? "codex-cli", registration }));
  const account = (session: "signed_in" | "signed_out" | "unknown", store: typeof AccountStore.Type) => ({ account: "secret-account", session, store });
  const wordsWith = async (setup: Setup) => {
    const document = await Effect.runPromise(supportOf({ engine: "answering", release: "0.1.0" }, Option.some(setup), "linux"));
    expect(JSON.stringify(document)).not.toContain("secret");
    return [document.managed_registration, document.provider_session, document.store, document.relay_link];
  };

  test("names the state that all programs with an entry share and the one that all accounts share, and unknown where they differ or none is there", async () => {
    const relay = "not_configured" as const;
    const seen = await Promise.all(
      [
        { clients: clientsWith(valid, { state: "absent" }, valid), accounts: [account("signed_out", "ready"), account("signed_out", "ready")], relay },
        { clients: clientsWith(outdated, { state: "changed" }), accounts: [account("signed_in", "locked")], relay },
        { clients: clientsWith(valid, outdated), accounts: [account("signed_out", "ready"), account("unknown", "key_missing")], relay },
        { clients: clientsWith(valid, { state: "unknown" }), accounts: [account("unknown", "key_missing")], relay },
        { clients: clientsWith({ state: "absent" }), accounts: [account("signed_in", "unreadable")], relay },
        { clients: clientsWith({ state: "absent" }), accounts: [], relay },
        { clients: clientsWith({ state: "needs_version_after", build: "2.0.25", profile: "work" }), relay },
      ].map(wordsWith),
    );
    expect(seen).toEqual([
      ["valid", "signed_out", "ready", relay],
      ["invalid", "signed_in", "locked", relay],
      ["unknown", "unknown", "unknown", relay],
      ["unknown", "unknown", "key_missing", relay],
      ["unknown", "signed_in", "unreadable", relay],
      ["unknown", "unknown", "unknown", relay],
      ["unknown", "unknown", "unknown", relay],
    ]);
  });

  test("is read for no longer than the time that is left, and a late, failed or never started read leaves it out", async () => {
    const setup: Setup = { clients: [], relay: "not_configured" };
    const seenFor = (left: number, read: Effect.Effect<Setup, string>) =>
      Effect.gen(function* () {
        let reads = 0;
        const end = (yield* Clock.monotonicTimeNanos) + BigInt(left) * 1_000_000n;
        const started = Effect.andThen(Effect.sync(() => void (reads += 1)), read);
        const fiber = yield* Effect.forkChild(Effect.flatMap(setupUntil(end, started), (found) => Effect.map(Clock.currentTimeMillis, (at) => ({ found: Option.isSome(found), at }))));
        for (let step = 0; step < 6_000 && fiber.pollUnsafe() === undefined; step += 1) {
          yield* Effect.yieldNow;
          yield* TestClock.adjust("1 millis");
        }
        return { ...(yield* Fiber.join(fiber)), reads };
      }).pipe(Effect.provide(TestClock.layer()), Effect.runPromise);
    expect({
      inTime: await seenFor(2_000, Effect.delay(Effect.succeed(setup), "1999 millis")),
      silent: await seenFor(2_000, Effect.never),
      failed: await seenFor(2_000, Effect.fail("refused")),
      broken: await seenFor(2_000, Effect.die(new Error("The action is unknown."))),
      over: await seenFor(0, Effect.succeed(setup)),
    }).toEqual({
      inTime: { found: true, at: 1_999, reads: 1 },
      silent: { found: false, at: 2_000, reads: 1 },
      failed: { found: false, at: 0, reads: 1 },
      broken: { found: false, at: 0, reads: 1 },
      over: { found: false, at: 0, reads: 0 },
    });
  });
});
