import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { DeviceAttempts } from "@ownmcp/contracts/device-activity";
import { AccountList, type Grant, type Level } from "@ownmcp/contracts/grant";
import type { Executor } from "@ownmcp/core/executor";
import { Effect, Layer, Option, Result, Schema, Stream } from "effect";
import { scratch } from "../test/harness.ts";
import { actionOver, callAction, enrolled, errorClassOf, fixtureLogo, fixtureRecipes, fixtureSite, integration, mcpAt, platformAt, runDaemon, scriptedLease, seedAccounts, testEndpoint } from "../test/platform-engine.ts";
import { freshSelector, layerAccountRegistry, layerRegistered, registryFile } from "./account-registry.ts";
import { AccountRegistry, AccountSource, type Enrolled, Recipes } from "./accounts.ts";
import { AccountLease } from "./dispatch.ts";
import type { Enrolment } from "./engine.ts";

const decodeList = Schema.decodeUnknownSync(AccountList);

const decodeAttempts = Schema.decodeUnknownSync(Schema.toType(DeviceAttempts));

const closers: Array<() => Promise<unknown>> = [];

afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
});

const inRegistry = <A, E>(root: string, use: (registry: AccountRegistry) => Effect.Effect<A, E>) => Effect.runPromise(Effect.scoped(Effect.provide(Effect.flatMap(AccountRegistry, use), layerAccountRegistry(root))));

const bound = (rows: ReadonlyArray<Enrolled>) => rows.map(({ account, paused }) => enrolled(account, paused));

const signedIn = Layer.effect(AccountSource)(
  Effect.map(AccountSource, (source) => AccountSource.of({ ...source, device: "device-1", current: Effect.map(source.current, bound), changes: Stream.map(source.changes, bound) })),
).pipe(Layer.provide(layerRegistered));

const recipes = Layer.succeed(Recipes)({ of: (named) => Option.fromUndefinedOr(fixtureRecipes.get(named)), logoOf: () => Option.some(fixtureLogo) });

const enrolmentIn = (root: string, lease: AccountLease["Service"]): Enrolment => Layer.mergeAll(signedIn, recipes, Layer.succeed(AccountLease)(lease)).pipe(Layer.provideMerge(layerAccountRegistry(root)));

const joinedIn = async (root: string, count: number) => {
  const accounts = Array.from({ length: count }, freshSelector);
  await inRegistry(root, (registry) => Effect.forEach(accounts, (account) => registry.enrol(account, integration, "several")));
  await seedAccounts(root, accounts);
  return accounts;
};

const startedAt = async (root: string, acquire: Parameters<typeof scriptedLease>[0]) => {
  const target = testEndpoint(scratch("pause-endpoint"));
  const engine = runDaemon(platformAt(root).place, target, undefined, enrolmentIn(root, scriptedLease(acquire).lease));
  await engine.announced;
  let stopping: Promise<unknown> | undefined;
  const stop = () => (stopping ??= engine.stop());
  closers.push(stop);
  const stateOf = async (account: string) => decodeList(await callAction(target, "account list", {})).accounts.find(({ selector }) => selector === account)?.state;
  return { target, stop, stateOf };
};

const grantedIn = (root: string, levels: { readonly [account: string]: Level }, exceptions: ReadonlyArray<string> = []) => {
  const grant: Grant = {
    principal: { entry: "stdio", profile: "default" },
    selection: { kind: "namedAccounts" },
    newTools: "level",
    known: [],
    entries: Object.entries(levels).map(([account, level]) => ({ kind: "account", account, integration, level, exceptions })),
  };
  fs.writeFileSync(path.join(root, "profiles.json"), JSON.stringify({ profiles: [{ id: "default", desktopControl: true }], grants: [grant] }));
};

const assistantAt = async (target: Parameters<typeof mcpAt>[0]) => {
  const client = await mcpAt(target, "default");
  closers.push(async () => client.close());
  const outcome = async (name: string, input: Parameters<typeof client.called>[1]) => {
    const reply = await client.called(name, input);
    return reply.error?.code ?? errorClassOf(reply) ?? reply.result?.["structuredContent"];
  };
  return { ...client, outcome };
};

const answerOf = async (reply: ReturnType<typeof actionOver>): Promise<unknown> => {
  const result = await reply;
  if (Result.isSuccess(result)) return result.success;
  return "paths" in result.failure ? [result.failure._tag, result.failure.paths] : result.failure._tag;
};

const until = async (holds: () => Promise<boolean>) => {
  for (const deadline = Date.now() + 10_000; Date.now() < deadline; await Bun.sleep(20)) if (await holds()) return true;
  return false;
};

const gate = () => {
  const reached = Promise.withResolvers<void>();
  const opened = Promise.withResolvers<void>();
  return { reached: reached.promise, open: opened.resolve, wait: Effect.promise(() => (reached.resolve(), opened.promise)) };
};

describe("the pause of an account", () => {
  test("a paused account keeps its tools listed, answers no call, not even from a stored answer, and looks like an absent one to a client without access", async () => {
    const root = scratch("pause-listed");
    const [covered = "", uncovered = ""] = await joinedIn(root, 2);
    const site = fixtureSite();
    grantedIn(root, { [covered]: "readWrite" }, ["whoami"]);
    const { target } = await startedAt(root, () => Effect.succeed(site.executor));
    const { listed, outcome } = await assistantAt(target);
    const read = (account: string) => outcome("get_conversation", { account, id: "c-1" });
    const live = await read(covered);
    const stored = await read(covered);
    const sent = site.requests().length;
    const tools = await listed();
    const answers = [await callAction(target, "account pause", { account: covered }), await callAction(target, "account pause", { account: uncovered })];
    const paused = {
      tools: await listed(),
      stored: await read(covered),
      write: await outcome("send_message", { account: covered, conversation: "c-1", text: "hi", intentId: "i-1" }),
      uncovered: await read(uncovered),
      absent: await read(freshSelector()),
      hidden: await outcome("whoami", { account: covered }),
    };
    const whilePaused = site.requests().length - sent;
    await callAction(target, "account resume", { account: covered });
    expect({ same: JSON.stringify(stored) === JSON.stringify(live), sent, answers, paused, whilePaused, resumed: await read(covered) }).toEqual({
      same: true,
      sent: 1,
      answers: [covered, uncovered].map((account) => ({ account, state: "paused" })),
      paused: { tools, stored: "AccountPaused", write: "AccountPaused", uncovered: "GrantDenied", absent: "GrantDenied", hidden: -32602 },
      whilePaused: 0,
      resumed: live,
    });
    expect(tools).toContain("send_message");
  });

  test("a paused account sends none of the calls that wait, and the pause answers after its one request at the site and before the request of another account", async () => {
    const root = scratch("pause-running");
    const [first = "", other = ""] = await joinedIn(root, 2);
    const site = fixtureSite();
    const arrived: Array<string> = [];
    const [atSite, ofOther, beforeSite] = [gate(), gate(), gate()];
    const executor: Executor = {
      ...site.executor,
      read: (request) =>
        Effect.suspend(() => {
          arrived.push(request.account === first ? "first" : "other");
          return Effect.andThen((request.account === first ? atSite : ofOther).wait, site.executor.read(request));
        }),
    };
    grantedIn(root, { [first]: "readWrite", [other]: "readWrite" });
    let leases = 0;
    const waiting = Promise.withResolvers<void>();
    const { target, stateOf } = await startedAt(root, (account) =>
      Effect.suspend(() => {
        if (account !== first) return Effect.succeed(executor);
        leases += 1;
        if (leases === 3) waiting.resolve();
        return leases === 1 ? Effect.succeed(executor) : Effect.as(beforeSite.wait, executor);
      }),
    );
    const { outcome } = await assistantAt(target);
    const held = outcome("whoami", { account: other });
    const running = outcome("whoami", { account: first });
    await Promise.all([atSite.reached, ofOther.reached]);
    const waits = [outcome("whoami", { account: first }), outcome("whoami", { account: first })];
    await waiting.promise;
    let answered = false;
    const pausing = callAction(target, "account pause", { account: first }).then((answer) => {
      answered = true;
      return answer;
    });
    const stored = await until(async () => (await stateOf(first)) === "paused");
    const early = answered;
    beforeSite.open();
    const refused = await Promise.all(waits);
    const stillRunning = !answered;
    atSite.open();
    const answer = await pausing;
    const requests = [...arrived].toSorted();
    ofOther.open();
    expect({ stored, early, refused, stillRunning, answer, requests, running: await running, held: await held }).toEqual({
      stored: true,
      early: false,
      refused: ["AccountPaused", "AccountPaused"],
      stillRunning: true,
      answer: { account: first, state: "paused" },
      requests: ["first", "other"],
      running: { id: first },
      held: { id: other },
    });
  });

  test("a pause is on disk while it still waits for a request, and holds after the next start", async () => {
    const root = scratch("pause-stopped");
    const [account = ""] = await joinedIn(root, 1);
    const site = fixtureSite();
    const atSite = gate();
    const engine = await startedAt(root, () => Effect.succeed({ ...site.executor, read: (request) => Effect.andThen(atSite.wait, site.executor.read(request)) } satisfies Executor));
    const call = (target: typeof engine.target) => answerOf(actionOver(target, "tool call", { tool: "whoami", account, input: {} }));
    const running = call(engine.target);
    await atSite.reached;
    let answered = false;
    const pausing = callAction(engine.target, "account pause", { account }).then(() => {
      answered = true;
    });
    const paused = await until(async () => (await inRegistry(root, ({ known }) => known)).some(({ held }) => held?._tag === "Paused"));
    const early = answered;
    atSite.open();
    await Promise.all([running, pausing]);
    await engine.stop();
    const again = await startedAt(root, () => Effect.succeed(site.executor));
    const sent = site.requests().length;
    expect({ paused, early, state: await again.stateOf(account), call: await call(again.target), requests: site.requests().length - sent }).toEqual({ paused: true, early: false, state: "paused", call: "AccountPaused", requests: 0 });
  });

  test("account pause and account resume need the right of limit set, answer a repeated call alike, and leave one entry each in activity device, but none for a text longer than a selector", async () => {
    const root = scratch("pause-rights");
    const [writes = "", reads = "", left = ""] = await joinedIn(root, 3);
    await inRegistry(root, (registry) => Effect.all([registry.apply(left, { _tag: "Disconnect" }), registry.apply(reads, { _tag: "SignedOutSeen", connection: 1 })]));
    const site = fixtureSite();
    grantedIn(root, { [writes]: "readWrite", [reads]: "read", [left]: "readWrite" });
    const { target, stateOf } = await startedAt(root, () => Effect.succeed(site.executor));
    const { outcome } = await assistantAt(target);
    const absent = freshSelector();
    const byAssistant = [];
    for (const [tool, account] of [["pause", writes], ["pause", writes], ["resume", writes], ["resume", writes], ["pause", reads], ["resume", reads], ["pause", absent], ["pause", left]] as const) byAssistant.push(await outcome(`ownmcp_account_${tool}`, { account }));
    const tooLong = await outcome("ownmcp_account_pause", { account: "a".repeat(13) });
    const untouched = await stateOf(reads);
    const byOwner = [];
    for (const [action, account] of [["account pause", reads], ["account resume", reads], ["account pause", absent], ["account resume", left]] as const) byOwner.push(await answerOf(actionOver(target, action, { account })));
    const { attempts } = decodeAttempts(await callAction(target, "activity device", {}));
    expect({ byAssistant, tooLong, untouched, byOwner }).toEqual({
      byAssistant: [{ account: writes, state: "paused" }, { account: writes, state: "paused" }, { account: writes, state: "active" }, { account: writes, state: "active" }, "GrantDenied", "GrantDenied", "GrantDenied", "InputInvalid"],
      tooLong: "InputInvalid",
      untouched: "signedOut",
      byOwner: [{ account: reads, state: "paused" }, { account: reads, state: "signedOut" }, ["InputInvalid", ["/account"]], ["InputInvalid", ["/account"]]],
    });
    expect(attempts.flatMap(({ by, action, target: on, outcome: end }) => (action === "account pause" || action === "account resume" ? [[by.kind, action, on, end]] : [])).toReversed()).toEqual([
      ["assistant", "account pause", writes, { kind: "returned", state: "paused" }],
      ["assistant", "account pause", writes, { kind: "returned", state: "paused" }],
      ["assistant", "account resume", writes, { kind: "returned", state: "active" }],
      ["assistant", "account resume", writes, { kind: "returned", state: "active" }],
      ["assistant", "account pause", reads, { kind: "failed", error: "GrantDenied" }],
      ["assistant", "account resume", reads, { kind: "failed", error: "GrantDenied" }],
      ["assistant", "account pause", absent, { kind: "failed", error: "GrantDenied" }],
      ["assistant", "account pause", left, { kind: "failed", error: "InputInvalid" }],
      ["owner", "account pause", reads, { kind: "returned", state: "paused" }],
      ["owner", "account resume", reads, { kind: "returned", state: "signedOut" }],
      ["owner", "account pause", absent, { kind: "failed", error: "InputInvalid" }],
      ["owner", "account resume", left, { kind: "failed", error: "InputInvalid" }],
    ]);
  });

  test("account pause and account resume answer StoreRefused while the accounts cannot be read", async () => {
    const root = scratch("pause-unread");
    fs.writeFileSync(registryFile(root), "no registry, ".repeat(400));
    const { target } = await startedAt(root, () => Effect.die(new Error("No browser starts here.")));
    const account = freshSelector();
    expect([await answerOf(actionOver(target, "account pause", { account })), await answerOf(actionOver(target, "account resume", { account }))]).toEqual(["StoreRefused", "StoreRefused"]);
  });
});
