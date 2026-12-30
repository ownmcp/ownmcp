import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Executor } from "@ownmcp.dev/core/executor";
import type { ScheduleSet } from "@ownmcp.dev/contracts/settings";
import { Unicode } from "@ownmcp.dev/mirror/unicode";
import { Context, Deferred, Duration, Effect, Fiber, Layer, Result, type Schema } from "effect";
import { type Enrolled, layerAccounts } from "./accounts.ts";
import { platformToolOf } from "./actions.ts";
import { layerPlatformDispatcher, platformDefinitions } from "./dispatch.ts";
import { owner, Principal } from "./profiles.ts";
import { accountZone, layerSettings, SettingsStores } from "./settings.ts";
import { scheduleOff, setLimit, setSchedule } from "./settings-actions.ts";
import type { EngineTool } from "./tools.ts";
import { unicode } from "../test/mirror-start.ts";
import { enrolled, enrolmentOf, fixtureSite, platformAt, scriptedLease, seedAccounts, sourceWith } from "../test/platform-engine.ts";

const directories: Array<string> = [];

afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

const installation = () => {
  const directory = mkdtempSync(path.join(process.platform === "win32" ? tmpdir() : "/tmp", "ownmcp-settings-race-"));
  directories.push(directory);
  return directory;
};

type Gate = { passing: number | undefined; readonly reached: Deferred.Deferred<void>; readonly release: Deferred.Deferred<void> };

const gated = (gate: Gate) =>
  Layer.effect(SettingsStores)(
    Effect.gen(function* () {
      const inner = yield* SettingsStores;
      return {
        ...inner,
        snapshot: (account, limits) =>
          Effect.tap(inner.snapshot(account, limits), () =>
            Effect.suspend(() => {
              if (gate.passing === undefined) return Effect.void;
              if (gate.passing > 0) {
                gate.passing -= 1;
                return Effect.void;
              }
              gate.passing = undefined;
              return Effect.andThen(Deferred.succeed(gate.reached, undefined), Deferred.await(gate.release));
            }),
          ),
      };
    }),
  ).pipe(Layer.provide(layerSettings));

type Stalling = { stalled: boolean; readonly reached: Deferred.Deferred<void> };

const composed = (root: string, gate: Gate, stalling: Stalling) =>
  Effect.gen(function* () {
    const site = fixtureSite();
    const executor: Executor = {
      ...site.executor,
      read: (request) =>
        request.operation === "composeToken" && stalling.stalled ? Effect.andThen(Deferred.succeed(stalling.reached, undefined), Effect.never) : site.executor.read(request),
    };
    const { lease } = scriptedLease(() => Effect.succeed(executor));
    const services = yield* Layer.build(
      layerPlatformDispatcher.pipe(
        Layer.provideMerge(Layer.merge(layerAccounts, gated(gate))),
        Layer.provideMerge(Layer.merge(platformAt(root).platform, enrolmentOf(sourceWith([enrolled("a")]), lease))),
        Layer.provide(Layer.succeed(Unicode)(unicode)),
      ),
    );
    const tools = new Map<string, EngineTool>();
    for (const { definition } of (yield* Effect.provideContext(platformDefinitions, services)).tools) tools.set(definition.name, yield* Effect.provideContext(platformToolOf(definition), services));
    const send = (text: string, intentId: string) =>
      Effect.suspend(() => {
        const tool = tools.get("send_message");
        if (tool === undefined) return Effect.die(new Error("No platform tool is named send_message."));
        const input: Schema.Json = { account: "a", conversation: "c-1", text, intentId };
        return Effect.map(Effect.result(Effect.provideService(tool.run(input), Principal, owner)), (result) => (Result.isSuccess(result) ? "passed" : result.failure._tag));
      });
    const context = Context.add(services, Principal, owner);
    const owned = <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.provideContext(effect, context);
    const settings = Context.get(services, SettingsStores);
    const revisions = settings.use("a", (stores) => Effect.all({ limit: Effect.map(stores.limits.show({ account: "a", key: "class", name: "message" }), ({ revision }) => revision), schedule: Effect.map(stores.schedule.show("a"), ({ revision }) => revision) }));
    return { send, owned, revisions };
  });

const always = { weekdays: ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"], start: "00:00", end: "24:00", zone: "Etc/UTC", interval: 1, anchor: "2026-01-05" } as const;

const never = { weekdays: ["monday"], start: "00:00", end: "00:01", zone: "Etc/UTC", interval: 52, anchor: "2000-01-03" } as const;

type Change = ReturnType<typeof setLimit> | ReturnType<typeof setSchedule> | ReturnType<typeof scheduleOff>;

type Changed = Effect.Effect<{ readonly status: string }, Effect.Error<Change>, Effect.Services<Change>>;

type Revisions = { readonly limit: string; readonly schedule: string };

type Setter = {
  readonly name: string;
  readonly before: (revisions: Revisions) => Changed | undefined;
  readonly during: (revisions: Revisions) => Changed;
  readonly called: string;
  readonly next: string;
};

const message = (limit: number, expectedRevision: string) => setLimit({ account: "a", key: "class", name: "message", limit, expectedRevision });

const rules = (rule: typeof always | typeof never, expectedRevision: string): ScheduleSet => ({ account: "a", rules: [{ rule: { ...rule, weekdays: [...rule.weekdays] } }], on: true, expectedRevision });

const setters: ReadonlyArray<Setter> = [
  { name: "a lowered limit", before: () => undefined, during: ({ limit }) => message(2, limit), called: "passed", next: "RateLimited" },
  { name: "a raised limit", before: ({ limit }) => message(2, limit), during: ({ limit }) => message(4, limit), called: "passed", next: "passed" },
  { name: "a schedule set closed", before: () => undefined, during: ({ schedule }) => setSchedule(rules(never, schedule)), called: "passed", next: "OutsideSchedule" },
  { name: "a schedule turned off", before: ({ schedule }) => setSchedule(rules(never, schedule)), during: ({ schedule }) => scheduleOff({ account: "a", expectedRevision: schedule }), called: "OutsideSchedule", next: "passed" },
];

describe("the admission permit of an account", () => {
  for (const setter of setters)
    for (const path of ["admission", "resume"] as const)
      test(`${setter.name} committed while the ${path} of a write holds its snapshot waits for that ${path}, and the next write follows it`, async () => {
        const gate: Gate = { passing: undefined, reached: Deferred.makeUnsafe<void>(), release: Deferred.makeUnsafe<void>() };
        const stalling: Stalling = { stalled: false, reached: Deferred.makeUnsafe<void>() };
        const seen = await Effect.runPromise(
          Effect.scoped(
            Effect.gen(function* () {
              const root = installation();
              yield* Effect.promise(() => seedAccounts(root));
              if (path === "resume") {
                stalling.stalled = true;
                yield* Effect.scoped(
                  Effect.gen(function* () {
                    const stopped = yield* composed(root, gate, stalling);
                    yield* Effect.forkChild(stopped.send("held", "k-held"));
                    yield* Deferred.await(stalling.reached);
                  }),
                );
                stalling.stalled = false;
              }
              const { send, owned, revisions } = yield* composed(root, gate, stalling);
              const prepared = setter.before(yield* revisions);
              if (prepared !== undefined) yield* owned(prepared);
              const current = yield* revisions;
              return yield* Effect.gen(function* () {
                gate.passing = path === "resume" ? 1 : 0;
                const call = yield* Effect.forkChild(send("held", "k-held"));
                yield* Deferred.await(gate.reached);
                const change = yield* Effect.forkChild(owned(setter.during(current)));
                yield* Effect.sleep(Duration.millis(200));
                const whileHeld = change.pollUnsafe() === undefined ? "waiting" : "done";
                yield* Deferred.succeed(gate.release, undefined);
                const called = yield* Fiber.join(call);
                const changed = yield* Fiber.join(change);
                const next = yield* send("next", "k-next");
                return { whileHeld, called, changed: changed.status, next };
              }).pipe(Effect.timeout(Duration.seconds(5)));
            }),
          ),
        );
        expect(seen).toEqual({ whileHeld: "waiting", called: setter.called, changed: "applied", next: setter.next });
      });
});

describe("the zone of an account", () => {
  test("a shipped host zone stays, and an unknown or absent host zone reads as Etc/UTC", () => {
    expect([accountZone("Europe/Berlin"), accountZone("Mars/Olympus"), accountZone(undefined)]).toEqual(["Europe/Berlin", "Etc/UTC", "Etc/UTC"]);
  });
});
