import { describe, expect, test } from "bun:test";
import path from "node:path";
import { errorMeta, toToolResult } from "@ownmcp.dev/contracts/errors";
import type { Grant } from "@ownmcp.dev/contracts/grant";
import { defaultProfile } from "@ownmcp.dev/contracts/profile";
import { type Dispatcher, makeDispatcher, type ReadBinding, settingsOf } from "@ownmcp.dev/core/dispatcher";
import { type Executor, ExecutorLease, fixedLease } from "@ownmcp.dev/core/executor";
import { authorize, type CurrentTool, idOf, isWrite, owner as ownerPrincipal, principalOf, type Resource, scopeOf } from "@ownmcp.dev/core/grant";
import { type Journal, journalMigrations, makeJournal } from "@ownmcp.dev/core/journal";
import type { Schedule } from "@ownmcp.dev/core/schedule";
import type { ReadTool } from "@ownmcp.dev/core/tool";
import { answerDigest } from "@ownmcp.dev/format/registry";
import { Cause, Clock, type Context, Deferred, Duration, Effect, Exit, Fiber, Layer, Option, Result, Schema, type Scope } from "effect";
import { Digest } from "effect/crypto";
import type { SqlClient } from "effect/sql";
import { TestClock } from "effect/testing";
import { layerZones } from "../../../packages/core/schedule.ts";
import { always, fixture, jsonRole, limitsOf, send, session, site, writeBinding } from "../../../packages/core/test/dispatch.ts";
import { runAt, sealed, start, withSql } from "../../../packages/core/test/journal-store.ts";
import { makeOrigin } from "../../../packages/core/test/origin.ts";
import { siteRecipeWith, storedPeople } from "../test/edited-recipe.ts";
import { scratch } from "../test/harness.ts";
import { fixtureRecipe, integration } from "../test/platform-engine.ts";
import { actionTools, layerActionsFor, platformToolOf } from "./actions.ts";
import { Accounts, PlatformTools } from "./admission.ts";
import { accountsOf, layerNoPlatform } from "../test/admission-seams.ts";
import { PlatformDispatcher } from "./dispatch.ts";
import { productToolNames } from "./product.ts";
import { regranted } from "../test/grants.ts";
import { connectionFor, fencedFor, openKinds, principalFor, sees } from "./policy.ts";
import { type ActionCaller, actingAs, actionCaller, type Caller, closedGrant, desktop, freshGrant, owner, Principal, Profiles, stdio } from "./profiles.ts";

type Holds<T extends true> = T;
type Branched<C> = [C] extends [Parameters<typeof principalFor>[0]] ? true : false;

export type ACallerWithAFourthTagIsNoInputOfThePolicy = Holds<Branched<Caller | { readonly _tag: "Root" }> extends false ? true : false>;
export type TheOwnerAProfileAndTheDesktopAreInputsOfThePolicy = Holds<Branched<Caller>>;

type Bindable<C> = [C] extends [Parameters<typeof layerActionsFor>[0]] ? true : false;

export type TheDesktopIsNoCallerOfTheActionLayer = Holds<Bindable<{ readonly _tag: "Desktop" }> extends false ? true : false>;
export type TheOwnerAndAProfileAreCallersOfTheActionLayer = Holds<Bindable<ActionCaller>>;

const registration = { _tag: "Registration", issuer: "https://studio.tail1234.ts.net", clientId: "A".repeat(22) } as const satisfies Caller;

const read = { name: "conversation_read", description: "Reads a conversation.", input: Schema.Struct({}), output: Schema.Struct({}), annotations: { readOnlyHint: true } } as const satisfies ReadTool;

type Tools = typeof send | typeof read;

const readBinding: ReadBinding = { output: read.output, operation: "conversation.read", origin: fixture, class: "read", route: "read", weight: 1, allowance: { invocation: 1, roles: { "conversation.read": 1 } }, task: { kind: "single", read: jsonRole("conversation.read") } };

const accounts: ReadonlyArray<Resource> = [{ kind: "account", account: session.account, integration: "fixture" }];

const tools: ReadonlyArray<CurrentTool> = [
  { name: send.name, effect: "write", integration: "fixture" },
  { name: read.name, effect: "read", integration: "fixture" },
];

const opened: Grant = { principal: stdio(defaultProfile), selection: { kind: "allAccounts", defaultLevel: "readWrite" }, newTools: "level", known: [], entries: [] };

const revoked = closedGrant(stdio(defaultProfile));

const platform = (held: ReadonlyArray<Resource> = accounts) => Layer.mergeAll(accountsOf(held), Layer.succeed(PlatformTools)({ current: Effect.succeed(tools) }));

const settle = Effect.forEach(Array.from({ length: 60 }), () => Effect.yieldNow, { discard: true });

const since = Effect.map(Clock.currentTimeMillis, (now) => now - start);

const classOf = (dispatcher: Dispatcher) => (tool: Tools["name"], input: Schema.Json) =>
  Effect.map(Effect.result(Effect.map(dispatcher.dispatch({ tool, input }), ({ value }) => value)), (result) => (Result.isSuccess(result) ? { result: result.success } : { error: toToolResult(result.failure)._meta[errorMeta].class }));

type Note = (label: string) => Effect.Effect<void>;

type Setup = {
  readonly executor?: (inner: Executor, note: Note) => Executor;
  readonly journal?: (journal: Journal, arm: (stall: Stall) => Effect.Effect<void>) => Journal;
  readonly schedule?: Effect.Effect<Schedule>;
  readonly caller?: Caller;
  readonly busy?: true;
};

type Stage = {
  readonly call: ReturnType<typeof classOf>;
  readonly origin: ReturnType<typeof makeOrigin>;
  readonly journal: Journal;
  readonly events: ReadonlyArray<readonly [string, number]>;
  readonly note: Note;
  readonly arm: (stall: Stall) => Effect.Effect<void>;
  readonly writes: () => number;
};

type Stall = { readonly statement: string; readonly delay: number; readonly end: string };

const stalling = (sql: SqlClient.SqlClient, note: Note) =>
  Effect.gen(function* () {
    const connection = yield* Effect.scoped(sql.reserve);
    const run = connection.executeUnprepared;
    const armed: Array<Stall> = [];
    const executeUnprepared: typeof run = (statement, params, transform) => {
      const stall = armed.find((held) => held.statement === statement);
      if (stall === undefined) return run(statement, params, transform);
      armed.splice(armed.indexOf(stall), 1);
      return Effect.gen(function* () {
        yield* note(statement);
        yield* Effect.sleep(stall.delay);
        const rows = yield* run(statement, params, transform);
        yield* note(stall.end);
        return rows;
      });
    };
    Object.assign(connection, { executeUnprepared });
    yield* Effect.addFinalizer(() => Effect.sync(() => void Object.assign(connection, { executeUnprepared: run })));
    return (stall: Stall) => Effect.sync(() => void armed.push(stall));
  });

const policed = <A, E>(setup: Setup, use: (stage: Stage) => Effect.Effect<A, E, Scope.Scope>) =>
  runAt(
    withSql(
      path.join(scratch("policy"), "dispatch.sqlite"),
      journalMigrations,
      (sql) =>
        Effect.gen(function* () {
          yield* regranted(opened);
          const journal = makeJournal(sql, { sealed });
          const origin = makeOrigin(site());
          const events: Array<readonly [string, number]> = [];
          const note: Note = (label) => Effect.flatMap(since, (at) => Effect.sync(() => void events.push([label, at])));
          const arm = yield* stalling(sql, note);
          let writes = 0;
          const counted: Executor = { ...origin.executor, write: (request) => Effect.andThen(Effect.sync(() => void (writes += 1)), origin.executor.write(request)) };
          const caller = setup.caller ?? actingAs(defaultProfile);
          const dispatcher = yield* makeDispatcher<Tools>(
            setup.journal?.(journal, arm) ?? journal,
            settingsOf(setup.busy === true ? limitsOf({ classLimit: 1000, routeLimit: 1000, dayLimit: 1000 }) : limitsOf(), setup.schedule ?? always),
            { message_send: writeBinding, conversation_read: readBinding },
            { ...session, scope: Result.match(principalFor(caller), { onFailure: () => session.scope, onSuccess: scopeOf }), authorities: yield* fencedFor(caller) },
          ).pipe(Effect.provideService(ExecutorLease, fixedLease(setup.executor?.(counted, note) ?? counted)), Effect.provide(Layer.mergeAll(Digest.layerWebCrypto, layerZones)));
          return yield* use({ call: classOf(dispatcher), origin, journal, events, note, arm, writes: () => writes });
        }).pipe(Effect.provide(platform())),
      "fresh",
    ),
  );

const held = () => {
  const reached = Deferred.makeUnsafe<void>();
  const released = Deferred.makeUnsafe<void>();
  return {
    passing: Effect.asVoid(Deferred.succeed(reached, undefined)),
    wait: Effect.andThen(Deferred.succeed(reached, undefined), Deferred.await(released)),
    stuck: Effect.andThen(Deferred.succeed(reached, undefined), Effect.never),
    reached: Deferred.await(reached),
    open: Effect.andThen(Deferred.succeed(released, undefined), settle),
  };
};

const setting = (grant: Grant, note: Note = () => Effect.void) =>
  Effect.gen(function* () {
    let returned: number | null = null;
    const fiber = yield* Effect.forkChild(
      Effect.gen(function* () {
        yield* regranted(grant);
        returned = yield* since;
        yield* note("setter");
      }),
      { startImmediately: true },
    );
    yield* settle;
    return { fiber, returned: () => returned };
  });

const sampled = (steps: ReadonlyArray<number>, returned: () => number | null) =>
  Effect.forEach(steps, (step) =>
    Effect.gen(function* () {
      yield* TestClock.adjust(step);
      yield* settle;
      return [yield* since, returned()] as const;
    }),
  );

const claimsOf = (journal: Journal) => Effect.map(Effect.orDie(journal.claims), (claims) => claims.map(({ state, outcome }) => [state, outcome]));

const writing = (inner: Executor, write: Executor["write"]): Executor => ({ ...inner, write });

const closedSchedule: Schedule = { on: true, closedDates: [], rules: [{ weekdays: ["thursday"], start: "10:00", end: "11:00", zone: "Etc/UTC", interval: 1, anchor: "2026-12-07" }] };

const lossSteps = [59_996, 4, 1, 1, 18, 1, 1, 3, 1, 1, 4, 1, 1, 5];

const atTheLoss: Array<readonly [number, number | null]> = [
  [60_000, null],
  [60_001, 60_001],
];

const expectedSamples = (end: number) =>
  lossSteps.reduce<Array<readonly [number, number | null]>>((samples, step) => {
    const at = (samples.at(-1)?.[0] ?? 0) + step;
    return [...samples, [at, at < end ? null : end]];
  }, []);

describe("the policy of a caller", () => {
  test("P1: refuses the owner scope as a profile, and gives a profile, the owner and the desktop their own scopes", () => {
    const scoped = (caller: Caller) => Result.match(principalFor(caller), { onFailure: (refusal) => refusal._tag, onSuccess: (principal): string => scopeOf(principal) });
    expect([scoped(actingAs("local-user/local")), scoped(actingAs("local-user")), scoped(owner), scoped(desktop)]).toEqual(["GrantDenied", "local-user", "local-user/local", "local-user/desktop"]);
  });

  test("P9: gives a registration a scope of its own, and refuses one whose issuer has a path", () => {
    const scoped = (issuer: string, clientId: string) => Result.match(principalFor({ _tag: "Registration", issuer, clientId }), { onFailure: (refusal) => refusal._tag, onSuccess: (principal): string => scopeOf(principal) });
    expect([scoped(registration.issuer, registration.clientId), scoped(`${registration.issuer}/secret-prefix`, registration.clientId), scoped(registration.issuer, "claude")]).toEqual([
      `tailscale/${registration.issuer}/${registration.clientId}`,
      "GrantDenied",
      "GrantDenied",
    ]);
  });

  test("P10: gives a registration and a forged caller a closed connection that runs nothing, and the owner and the desktop an open one", async () => {
    const forged: Caller = JSON.parse(JSON.stringify({ _tag: "Root" }));
    const observed = await Effect.runPromise(
      Effect.forEach([registration, forged, owner, desktop], (caller) =>
        Effect.gen(function* () {
          const connection = yield* connectionFor(caller);
          let ran = false;
          const answer = yield* Effect.result(connection.during("refused")(Effect.sync(() => (ran = true))));
          return { open: connection.open(), ran, refused: Result.isFailure(answer) };
        }),
      ),
    );
    const [shut, open] = [{ open: false, ran: false, refused: true }, { open: true, ran: true, refused: false }];
    expect(observed).toEqual([shut, shut, open, open]);
  });

  test("P11: a registration that no store holds reads and writes nothing and leaves no claim, and is a caller of the device's actions", async () => {
    const observed = await policed({ caller: registration }, ({ call, journal, origin }) =>
      Effect.gen(function* () {
        const outcomes = [yield* call("message_send", { text: "hello", intentId: "i" }), yield* call("conversation_read", {})];
        return { outcomes, claims: yield* claimsOf(journal), sent: origin.sent().length };
      }),
    );
    const bound: Context.Service.Shape<typeof Principal> = JSON.parse(JSON.stringify(registration));
    const acting = Result.match(await Effect.runPromise(Effect.result(Effect.provideService(actionCaller, Principal, bound))), { onFailure: ({ _tag }) => _tag, onSuccess: ({ _tag }) => _tag });
    expect({ ...observed, acting }).toEqual({ outcomes: [{ error: "GrantDenied" }, { error: "GrantDenied" }], claims: [], sent: 0, acting: "Registration" });
  });

  test("P2: refuses a forged caller tag and leaves no claim when it dispatches", async () => {
    const forged: Caller = JSON.parse(JSON.stringify({ _tag: "Root" }));
    const observed = await policed({ caller: forged }, ({ call, journal, origin }) =>
      Effect.gen(function* () {
        const outcome = yield* call("message_send", { text: "hello", intentId: "i" });
        return { outcome, claims: yield* claimsOf(journal), sent: origin.sent().length };
      }),
    );
    expect({ policy: Result.match(principalFor(forged), { onFailure: (refusal) => refusal._tag, onSuccess: ({ _tag }) => _tag }), ...observed }).toEqual({ policy: "GrantDenied", outcome: { error: "GrantDenied" }, claims: [], sent: 0 });
  });

  test("P3: gives the owner write on both accounts of the current account list", async () => {
    const both: ReadonlyArray<Resource> = [...accounts, { kind: "account", account: "account-b", integration: "fixture" }];
    const decided = await Effect.runPromise(
      Effect.gen(function* () {
        const fenced = yield* fencedFor(owner);
        return yield* fenced((current) =>
          Effect.succeed(both.map((resource) => Result.match(authorize(current, { tool: send.name, account: idOf(resource) }), { onFailure: (refusal) => refusal._tag, onSuccess: (authority) => (isWrite(authority) ? "write" : "read") }))),
        );
      }).pipe(Effect.provide(platform(both))),
    );
    expect(decided).toEqual(["write", "write"]);
  });

  test("P4: a revocation during a held admission waits for it and then refuses the write before its marker", async () => {
    const admission = held();
    const observed = await policed({ schedule: Effect.andThen(admission.wait, always) }, ({ call, journal, origin }) =>
      Effect.gen(function* () {
        const running = yield* Effect.forkChild(call("message_send", { text: "hello", intentId: "i" }));
        yield* admission.reached;
        const setter = yield* setting(revoked);
        const pending = setter.returned() === null;
        yield* admission.open;
        yield* Fiber.join(setter.fiber);
        return { pending, outcome: yield* Fiber.join(running), mutations: origin.mutations(), claims: yield* claimsOf(journal) };
      }),
    );
    expect(observed).toEqual({ pending: true, outcome: { error: "GrantDenied" }, mutations: 0, claims: [["released", "not_sent"]] });
  });

  test("P7: a call that arrives behind a queued revocation is checked after it and leaves no claim", async () => {
    const proof = held();
    const observed = await policed({ executor: (inner) => writing(inner, (request) => Effect.andThen(proof.wait, inner.write(request))) }, ({ call, journal }) =>
      Effect.gen(function* () {
        const first = yield* Effect.forkChild(call("message_send", { text: "hello", intentId: "i-1" }));
        yield* proof.reached;
        const setter = yield* setting(revoked);
        const second = yield* Effect.forkChild(call("message_send", { text: "other", intentId: "i-2" }), { startImmediately: true });
        yield* settle;
        yield* proof.open;
        yield* Fiber.join(setter.fiber);
        yield* Fiber.join(first);
        return { second: yield* Fiber.join(second), claims: (yield* claimsOf(journal)).length };
      }),
    );
    expect(observed).toEqual({ second: { error: "GrantDenied" }, claims: 1 });
  });

  test("P8: fifty reads return while a write is held in its proof, and a setter that starts afterwards waits", async () => {
    const proof = held();
    const observed = await policed({ busy: true, executor: (inner) => writing(inner, (request) => Effect.andThen(proof.wait, inner.write(request))) }, ({ call }) =>
      Effect.gen(function* () {
        const running = yield* Effect.forkChild(call("message_send", { text: "hello", intentId: "i" }));
        yield* proof.reached;
        const reads = yield* Effect.forEach(Array.from({ length: 50 }), () => call("conversation_read", {}), { concurrency: "unbounded" });
        const setter = yield* setting(opened);
        const pending = setter.returned() === null;
        yield* proof.open;
        yield* Fiber.join(setter.fiber);
        yield* Fiber.join(running);
        return { answered: reads.filter((reply) => "result" in reply).length, pending };
      }),
    );
    expect(observed).toEqual({ answered: 50, pending: true });
  });

  test("D8: a revocation that starts during the proof of a write waits through the reply and then withholds it", async () => {
    const proof = held();
    const reply = held();
    const observed = await policed(
      {
        executor: (inner, note) =>
          writing(inner, (request) =>
            Effect.gen(function* () {
              yield* note("proof");
              yield* proof.wait;
              yield* note(request.operation);
              const answer = yield* inner.write(request);
              yield* reply.wait;
              yield* note("reply");
              return answer;
            }),
          ),
      },
      ({ call, origin, events, note }) =>
        Effect.gen(function* () {
          const running = yield* Effect.forkChild(call("message_send", { text: "hello", intentId: "i" }));
          yield* proof.reached;
          const setter = yield* setting(revoked, note);
          const inProof = setter.returned() === null;
          yield* proof.open;
          yield* reply.reached;
          yield* settle;
          const inReply = setter.returned() === null;
          yield* reply.open;
          yield* Fiber.join(setter.fiber);
          return { inProof, inReply, log: events.map(([label]) => label), mutations: origin.mutations(), outcome: yield* Fiber.join(running) };
        }),
    );
    expect(observed).toEqual({ inProof: true, inReply: true, log: ["proof", "message.send", "reply", "setter"], mutations: 1, outcome: { error: "OutcomeUnknown" } });
  });
});

describe("the kinds that a caller may read in an account", () => {
  const siteTools = Object.entries(fixtureRecipe.document.tools).map(([name, { task }]): CurrentTool => ({ name, effect: task.kind === "tokenThenWrite" ? "write" : "read", integration }));
  const reads = siteTools.flatMap(({ name, effect }) => (effect === "read" ? [name] : []));
  const site: ReadonlyArray<Resource> = [{ kind: "account", account: "a", integration }];
  const principal = Result.getOrThrow(principalOf(stdio(defaultProfile)));
  const heldBy = (level: "read" | "none", exceptions: ReadonlyArray<string>) =>
    ({ accounts: site, tools: siteTools, principal, grant: { ...opened, entries: [{ kind: "account", account: "a", integration, level, exceptions }] } }) as const;
  const kindsOf = ({ open, closed }: ReturnType<typeof openKinds>) => ({ open, closed });
  const withOnly = (...tools: ReadonlyArray<string>) => kindsOf(openKinds(heldBy("read", reads.filter((name) => !tools.includes(name))), "a", fixtureRecipe));

  test.each([
    ["every read tool", reads, ["conversation", "message"], []],
    ["one tool that returns a conversation with its messages", ["read_conversation"], ["conversation", "message"], []],
    ["one tool that returns the details of a list", ["list_conversation_details"], ["conversation", "message"], []],
    ["a tool that returns messages alone", ["list_messages"], ["message"], ["conversation"]],
    ["a tool that lists conversations, which hold messages elsewhere", ["list_conversations"], [], ["conversation", "message"]],
    ["a tool that returns neither", ["whoami"], [], ["conversation", "message"]],
  ])("with %s", (_, tools, open, closed) => {
    expect(withOnly(...tools)).toEqual({ open, closed });
  });

  test("are all open to the owner, and none without a right and for an account of another integration", () => {
    const all = { open: ["conversation", "message"], closed: [] };
    expect({
      owner: kindsOf(openKinds({ accounts: site, tools: siteTools, principal: ownerPrincipal }, "a", fixtureRecipe)),
      none: kindsOf(openKinds(heldBy("none", []), "a", fixtureRecipe)),
      elsewhere: kindsOf(openKinds({ ...heldBy("read", []), accounts: [{ kind: "account", account: "a", integration: "other" }] }, "a", fixtureRecipe)),
    }).toEqual({ owner: all, none: { open: [], closed: ["conversation", "message"] }, elsewhere: { open: [], closed: [] } });
  });

  test("come from the lists of a recipe, and a page that is stored under a kind neither opens it nor brings a row of it", () => {
    const recipe = siteRecipeWith(storedPeople);
    const tools = Object.keys(storedPeople).flatMap((at) => (at.startsWith("tools.") ? [{ name: at.slice("tools.".length), effect: "read", integration } as const] : []));
    const withOpen = (...names: ReadonlyArray<string>) => openKinds({ ...heldBy("read", tools.flatMap(({ name }) => (names.includes(name) ? [] : [name]))), tools }, "a", recipe);
    const list = recipe.operations.get("listPeople");
    if (list === undefined) throw new Error("The recipe lists no people.");
    expect({ page: withOpen("read_person"), sections: withOpen("read_person_parts"), list: withOpen("list_people") }).toEqual({
      page: { open: [], closed: ["person"], accepted: [] },
      sections: { open: [], closed: ["person"], accepted: [] },
      list: { open: ["person"], closed: [], accepted: [{ digest: answerDigest(recipe, list), entity: "person" }] },
    });
  });

  test("belong to an account that the caller sees at any level above none", () => {
    expect([sees(heldBy("read", reads), "a"), sees(heldBy("none", []), "a"), sees(heldBy("read", []), "b")]).toEqual([true, false, false]);
  });
});

describe("a grant save beside a slow write", () => {
  const [A, B] = [actingAs(defaultProfile), actingAs("other")];
  const reading = (profile: string): Grant => ({ ...freshGrant(stdio(profile)), selection: { kind: "allAccounts", defaultLevel: "read" } });

  type Beside = { readonly call: (label: string, caller: Caller) => Effect.Effect<unknown>; readonly save: (label: string, grant: Grant) => Effect.Effect<unknown> };

  test.each<readonly [string, (beside: Beside) => Effect.Effect<unknown>, ReadonlyArray<string>, ReadonlyArray<string>]>([
    ["a call of another assistant passes a save that waits for the write", ({ call, save }) => Effect.andThen(save("save for A", reading(defaultProfile)), call("call of B", B)), ["call of B: readWrite"], ["write of A: readWrite", "save for A"]],
    ["the save for another assistant does not wait", ({ save }) => save("save for B", reading("other")), ["save for B"], ["write of A: readWrite"]],
    ["the save for the same assistant waits, and its next call waits for the save and has the new grant", ({ call, save }) => Effect.andThen(save("save for A", reading(defaultProfile)), call("next call of A", A)), [], ["write of A: readWrite", "save for A", "next call of A: read"]],
    ["the owner passes a save that waits for the write", ({ call, save }) => Effect.andThen(save("save for A", reading(defaultProfile)), call("call of the owner", owner)), ["call of the owner: no grant"], ["write of A: readWrite", "save for A"]],
  ])("%s", async (_, steps, whileItRuns, afterIt) => {
    const seen = await Effect.runPromise(
      Effect.gen(function* () {
        yield* Profiles.use((profiles) => profiles.open("other", "codex-cli"));
        for (const profile of [defaultProfile, "other"]) yield* regranted(freshGrant(stdio(profile)));
        const log: Array<string> = [];
        const fibers: Array<Fiber.Fiber<unknown, unknown>> = [];
        const started = <A, E, R>(work: Effect.Effect<A, E, R>) => Effect.andThen(Effect.map(Effect.forkChild(work, { startImmediately: true }), (fiber) => void fibers.push(fiber)), settle);
        const called = (label: string, caller: Caller, inside: Effect.Effect<void> = Effect.void) =>
          started(
            Effect.flatMap(fencedFor(caller), (fenced) =>
              fenced((current) => {
                const level = !("grant" in current) ? "no grant" : current.grant.selection.kind === "allAccounts" ? current.grant.selection.defaultLevel : "closed";
                return Effect.andThen(inside, Effect.sync(() => void log.push(`${label}: ${level}`)));
              }),
            ).pipe(Effect.provide(platform())),
          );
        const write = held();
        yield* called("write of A", A, write.wait);
        yield* write.reached;
        yield* steps({ call: called, save: (label, grant) => started(Effect.andThen(regranted(grant), Effect.sync(() => void log.push(label)))) });
        const whileItRuns = [...log];
        yield* write.open;
        yield* Effect.forEach(fibers, Fiber.join);
        return { whileItRuns, afterIt: log.slice(whileItRuns.length).sort() };
      }),
    );
    expect(seen).toEqual({ whileItRuns: [...whileItRuns], afterIt: [...afterIt].sort() });
  });
});

describe("the bound on a setter's wait", () => {
  test("D14a: a write whose proof never returns holds a revocation until its loss point at 60,001 ms", async () => {
    const proof = held();
    const observed = await policed({ executor: (inner) => writing(inner, () => proof.stuck) }, ({ call, journal }) =>
      Effect.gen(function* () {
        const running = yield* Effect.forkChild(call("message_send", { text: "hello", intentId: "i" }));
        yield* proof.reached;
        const setter = yield* setting(revoked);
        const samples = yield* sampled([60_000, 1], setter.returned);
        return { samples, claims: yield* claimsOf(journal), outcome: yield* Fiber.join(running) };
      }),
    );
    expect(observed).toEqual({ samples: atTheLoss, claims: [["dispatched", "maybe_committed"]], outcome: { error: "OutcomeUnknown" } });
  });

  test("D14b: a marker step delayed by 30 ms is taken from the write, so the setter returns 60,001 ms after the region's entry", async () => {
    const proof = held();
    const marker = held();
    const observed = await policed(
      { executor: (inner) => writing(inner, () => proof.stuck), journal: (journal) => ({ ...journal, handoff: (...args) => Effect.andThen(Effect.andThen(marker.passing, Effect.sleep(30)), journal.handoff(...args)) }) },
      ({ call }) =>
        Effect.gen(function* () {
          const running = yield* Effect.forkChild(call("message_send", { text: "hello", intentId: "i" }));
          yield* marker.reached;
          const setter = yield* setting(revoked);
          yield* TestClock.adjust(30);
          yield* proof.reached;
          const samples = yield* sampled([59_970, 1], setter.returned);
          yield* Fiber.join(running);
          return samples;
        }),
    );
    expect(observed).toEqual(atTheLoss);
  });

  test("D14c: a handoff that waits before its marker and never continues ends StoreLocked at 60,001 ms and releases its claim", async () => {
    const marker = held();
    const observed = await policed({ journal: (journal) => ({ ...journal, handoff: (...args) => Effect.andThen(marker.stuck, journal.handoff(...args)) }) }, ({ call, journal, writes }) =>
      Effect.gen(function* () {
        const running = yield* Effect.forkChild(call("message_send", { text: "hello", intentId: "i" }));
        yield* marker.reached;
        const setter = yield* setting(opened);
        const samples = yield* sampled([60_000, 1], setter.returned);
        return { samples, outcome: yield* Fiber.join(running), writes: writes(), claims: yield* claimsOf(journal) };
      }),
    );
    expect(observed).toEqual({ samples: atTheLoss, outcome: { error: "StoreLocked" }, writes: 0, claims: [["released", "not_sent"]] });
  });

  test("D14k: 30 ms of blocking work at the region's entry leaves its loss point at 60,001 ms after the entry", async () => {
    let now = 0;
    const alarms = new Map<number, () => void>();
    const nanos = () => BigInt(now) * 1_000_000n;
    const clock: Clock.Clock = {
      currentTimeMillisUnsafe: () => now,
      currentTimeMillis: Effect.sync(() => now),
      currentTimeNanosUnsafe: nanos,
      currentTimeNanos: Effect.sync(nanos),
      monotonicTimeNanosUnsafe: nanos,
      monotonicTimeNanos: Effect.sync(nanos),
      sleep: (duration) =>
        Effect.callback((resume) => {
          const target = now + Duration.toMillis(duration);
          alarms.set(target, () => resume(Effect.void));
          return Effect.sync(() => void alarms.delete(target));
        }),
    };
    const at = (time: number) =>
      Effect.andThen(
        Effect.sync(() => {
          now = time;
          for (const [target, wake] of alarms) if (target <= now) wake();
        }),
        settle,
      );
    const observed = await Effect.runPromise(
      Effect.gen(function* () {
        const fenced = yield* fencedFor(actingAs(defaultProfile));
        const running = yield* Effect.forkChild(Effect.result(fenced(() => Effect.andThen(Effect.sync(() => void (now += 30)), Effect.never))), { startImmediately: true });
        yield* settle;
        const setter = yield* setting(opened);
        const samples: Array<readonly [number, number | null]> = [];
        for (const time of [60_000, 60_001]) {
          yield* at(time);
          samples.push([time, setter.returned() === null ? null : time]);
        }
        yield* at(60_031);
        const result = yield* Fiber.join(running);
        return { samples, outcome: Result.isFailure(result) ? result.failure._tag : "returned" };
      }).pipe(Effect.provide(platform()), Effect.provideService(Clock.Clock, clock)),
    );
    expect(observed).toEqual({ samples: atTheLoss, outcome: "Expired" });
  });

  test("D14d: a reply at exactly 60,000 ms is delivered to the journal, and the revocation queued behind it returns then", async () => {
    const proof = held();
    const observed = await policed({ executor: (inner) => writing(inner, (request) => Effect.andThen(Effect.andThen(proof.wait, Effect.sleep(60_000)), inner.write(request))) }, ({ call, journal }) =>
      Effect.gen(function* () {
        const running = yield* Effect.forkChild(call("message_send", { text: "hello", intentId: "i" }));
        yield* proof.reached;
        yield* proof.open;
        const setter = yield* setting(revoked);
        const samples = yield* sampled([59_999, 1, 1], setter.returned);
        return { samples, claims: yield* claimsOf(journal), outcome: yield* Fiber.join(running) };
      }),
    );
    expect(observed).toEqual({
      samples: [
        [59_999, null],
        [60_000, 60_000],
        [60_001, 60_000],
      ] satisfies ReadonlyArray<readonly [number, number | null]>,
      claims: [["settled", "committed"]],
      outcome: { error: "OutcomeUnknown" },
    });
  });

  test("D14e: an admission that never continues ends StoreLocked at 60,001 ms with no request", async () => {
    const admission = held();
    const observed = await policed({ schedule: Effect.andThen(admission.stuck, always) }, ({ call, journal, origin }) =>
      Effect.gen(function* () {
        const running = yield* Effect.forkChild(call("message_send", { text: "hello", intentId: "i" }));
        yield* admission.reached;
        const setter = yield* setting(opened);
        const samples = yield* sampled([60_000, 1], setter.returned);
        return { samples, outcome: yield* Fiber.join(running), sent: origin.sent().length, claims: yield* claimsOf(journal) };
      }),
    );
    expect(observed).toEqual({ samples: atTheLoss, outcome: { error: "StoreLocked" }, sent: 0, claims: [] });
  });

  test("D14f: a handoff that waits after its committed marker and never sends settles the attempt as uncertain at 60,001 ms", async () => {
    const send = held();
    const observed = await policed({ journal: (journal) => ({ ...journal, handoff: (claim, sending, ...rest) => journal.handoff(claim, Effect.andThen(send.stuck, sending), ...rest) }) }, ({ call, journal, origin, writes }) =>
      Effect.gen(function* () {
        const running = yield* Effect.forkChild(call("message_send", { text: "hello", intentId: "i" }));
        yield* send.reached;
        const setter = yield* setting(opened);
        const samples = yield* sampled([60_000, 1], setter.returned);
        const outcome = yield* Fiber.join(running);
        const attempt = Option.map(yield* Effect.orDie(journal.attemptByIntent(session.account, scopeOf(Result.getOrThrow(principalFor(actingAs(defaultProfile)))), "i")), ({ attempt }) => attempt.state);
        const before = origin.sent().length;
        const retry = yield* call("message_send", { text: "hello", intentId: "i" });
        return { samples, outcome, attempt, writes: writes(), claims: yield* claimsOf(journal), retry, retried: origin.sent().length - before };
      }),
    );
    expect(observed).toEqual({
      samples: atTheLoss,
      outcome: { error: "OutcomeUnknown" },
      attempt: Option.some("maybe_committed"),
      writes: 0,
      claims: [["dispatched", "maybe_committed"]],
      retry: { error: "OutcomeUnknown" },
      retried: 0,
    });
  });

  test("D14g: a rollback that starts at the loss point holds the gate until it ends at 60,026 ms and not longer", async () => {
    const check = held();
    const inside = (journal: Journal): Journal => ({ ...journal, admit: (budgets, admission, opened) => journal.admit(budgets, admission, (now) => Effect.andThen(check.stuck, opened?.(now) ?? Effect.void)) });
    const observed = await policed({ journal: inside }, ({ call, journal, origin, events, note, arm }) =>
      Effect.gen(function* () {
        yield* arm({ statement: "ROLLBACK", delay: 25, end: "transaction-end" });
        const running = yield* Effect.forkChild(call("message_send", { text: "hello", intentId: "i" }));
        yield* check.reached;
        const setter = yield* setting(opened, note);
        const samples = yield* sampled(lossSteps, setter.returned);
        return { events, samples, outcome: yield* Fiber.join(running), claims: yield* claimsOf(journal), sent: origin.sent().length };
      }),
    );
    expect(observed).toEqual({
      events: [
        ["ROLLBACK", 60_001],
        ["transaction-end", 60_026],
        ["setter", 60_026],
      ],
      samples: expectedSamples(60_026),
      outcome: { error: "StoreLocked" },
      claims: [],
      sent: 0,
    });
  });

  test("D14h: a rollback of a closed schedule that starts at 59,996 ms holds the gate until it ends at 60,021 ms", async () => {
    const admission = held();
    const observed = await policed({ schedule: Effect.andThen(Effect.andThen(admission.passing, Effect.sleep(59_996)), Effect.succeed(closedSchedule)) }, ({ call, journal, origin, events, note, arm }) =>
      Effect.gen(function* () {
        yield* arm({ statement: "ROLLBACK", delay: 25, end: "transaction-end" });
        const running = yield* Effect.forkChild(call("message_send", { text: "hello", intentId: "i" }));
        yield* admission.reached;
        const setter = yield* setting(opened, note);
        const samples = yield* sampled(lossSteps, setter.returned);
        return { events, samples, outcome: yield* Fiber.join(running), claims: yield* claimsOf(journal), sent: origin.sent().length };
      }),
    );
    expect(observed).toEqual({
      events: [
        ["ROLLBACK", 59_996],
        ["transaction-end", 60_021],
        ["setter", 60_021],
      ],
      samples: expectedSamples(60_021),
      outcome: { error: "StoreLocked" },
      claims: [],
      sent: 0,
    });
  });

  test("D14i: a transaction start delayed past the loss point holds the gate through its start and the rollback that ends it", async () => {
    const admission = held();
    const observed = await policed({ journal: (journal) => ({ ...journal, admit: (...args) => Effect.andThen(Effect.andThen(admission.passing, Effect.sleep(59_996)), journal.admit(...args)) }) }, ({ call, journal, origin, events, note, arm }) =>
      Effect.gen(function* () {
        yield* arm({ statement: "BEGIN IMMEDIATE", delay: 30, end: "begin-end" });
        yield* arm({ statement: "ROLLBACK", delay: 0, end: "transaction-end" });
        const running = yield* Effect.forkChild(call("message_send", { text: "hello", intentId: "i" }));
        yield* admission.reached;
        const setter = yield* setting(opened, note);
        const samples = yield* sampled(lossSteps, setter.returned);
        return { events, samples, outcome: yield* Fiber.join(running), claims: yield* claimsOf(journal), sent: origin.sent().length };
      }),
    );
    expect(observed).toEqual({
      events: [
        ["BEGIN IMMEDIATE", 59_996],
        ["begin-end", 60_026],
        ["ROLLBACK", 60_026],
        ["transaction-end", 60_026],
        ["setter", 60_026],
      ],
      samples: expectedSamples(60_026),
      outcome: { error: "StoreLocked" },
      claims: [],
      sent: 0,
    });
  });

  test("D14j: a marker commit that starts at 59,996 ms holds the gate until it ends at 60,026 ms and leaves the write uncertain", async () => {
    const marker = held();
    const observed = await policed(
      {
        journal: (journal, arm) => ({
          ...journal,
          handoff: (...args) => Effect.andThen(Effect.andThen(marker.passing, Effect.andThen(Effect.sleep(59_996), arm({ statement: "COMMIT", delay: 30, end: "transaction-end" }))), journal.handoff(...args)),
        }),
      },
      ({ call, journal, events, note, writes }) =>
        Effect.gen(function* () {
          const running = yield* Effect.forkChild(call("message_send", { text: "hello", intentId: "i" }));
          yield* marker.reached;
          const setter = yield* setting(opened, note);
          const samples = yield* sampled(lossSteps, setter.returned);
          return { events, samples, outcome: yield* Fiber.join(running), claims: yield* claimsOf(journal), writes: writes() };
        }),
    );
    expect(observed).toEqual({
      events: [
        ["COMMIT", 59_996],
        ["transaction-end", 60_026],
        ["setter", 60_026],
      ],
      samples: expectedSamples(60_026),
      outcome: { error: "OutcomeUnknown" },
      claims: [["dispatched", "maybe_committed"]],
      writes: 0,
    });
  });
});

const validInputs: { readonly [tool: string]: Schema.Json } = {
  ownmcp_settings_set: { autostart: true },
  ownmcp_account_pause: { account: session.account },
  ownmcp_account_resume: { account: session.account },
  ownmcp_account_disconnect: { account: session.account },
  ownmcp_account_label: { account: session.account, label: "Work" },
  ownmcp_account_connect: { account: session.account },
  ownmcp_attempt_show: { attemptId: "h1" },
  ownmcp_attempt_check: { attemptId: "h1" },
  ownmcp_attempt_list: { tool: send.name, account: session.account },
  ownmcp_schedule_show: { account: session.account },
  ownmcp_schedule_set: { account: session.account, rules: [], on: false, expectedRevision: "r" },
  ownmcp_schedule_off: { account: session.account, expectedRevision: "r" },
  ownmcp_limit_show: { account: session.account },
  ownmcp_limit_set: { account: session.account, key: "day", limit: 1, expectedRevision: "r" },
  ownmcp_activity_list: { account: session.account },
  ownmcp_event_read: { account: session.account, after: "p1" },
  ownmcp_feed_snapshot: { account: session.account },
  ownmcp_storage_reclaim: { selections: ["AAAAAAAAAAAAAAAAAAAAAA.AAAAAAAAAAAAAAAAAAAAAA"] },
};

describe("a desktop bound as the principal of an engine tool", () => {
  test("P13: is GrantDenied by every action tool and by a platform tool for a valid input, and reaches no handler and no platform dispatch", async () => {
    const bound: Caller = desktop;
    const dispatched: Array<string> = [];
    const recording = { call: (_: unknown, caller: Caller) => Effect.sync(() => (dispatched.push(caller._tag), { value: {} })), definitionOf: () => Effect.succeedNone, refusalOf: () => Effect.succeed({ _tag: "GrantDenied" as const }), check: (_: unknown, caller: Caller) => Effect.sync(() => void dispatched.push(caller._tag)) };
    const outcomes = await Effect.runPromise(
      Effect.gen(function* () {
        const tools = [...(yield* actionTools), yield* platformToolOf(read)];
        return yield* Effect.forEach(tools, (tool) =>
          Effect.map(Effect.exit(Effect.provideService(tool.run(validInputs[tool.definition.name] ?? {}), Principal, bound)), (exit) => [tool.definition.name, Exit.isSuccess(exit) ? "answered" : Option.match(Cause.findErrorOption(exit.cause), { onNone: () => "defect", onSome: ({ _tag }) => _tag })] as const),
        );
      }).pipe(Effect.provideService(PlatformDispatcher, recording), Effect.provide(layerNoPlatform)),
    );
    expect({ outcomes: Object.fromEntries(outcomes), dispatched }).toEqual({ outcomes: Object.fromEntries([...productToolNames, read.name].map((name) => [name, "GrantDenied"])), dispatched: [] });
  });
});
