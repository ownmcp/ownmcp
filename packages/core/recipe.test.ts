import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { errorMeta, toToolResult } from "@ownmcp/contracts/errors";
import { type RecordedBody, type ReplayCase, validateCases } from "@ownmcp/format/cases";
import { type CompiledRecipe, validateRecipe } from "@ownmcp/format/document";
import { matches } from "@ownmcp/format/request";
import { summarizeTool } from "@ownmcp/format/summary";
import { Deferred, Effect, Fiber, Layer, Result, type Schema } from "effect";
import { Digest } from "effect/crypto";
import { makeDispatcher } from "./dispatcher.ts";
import { type Executor, fixedLease, ExecutorLease, ReplyLost, type SessionReply, type SessionRequest } from "./executor.ts";
import { type Journal } from "./journal.ts";
import { type CompileFailure, compileRecipe, compileTools, continuationOf, type RecipeContext } from "./recipe.ts";
import { layerZones } from "./schedule.ts";
import { always, session } from "./test/dispatch.ts";
import { budgetOf, runAt, withJournal } from "./test/journal-store.ts";
import { periodWindow } from "./windows.ts";

type Json = Schema.Json;

const fixture = readFileSync(new URL("../format/fixture-recipe.json", import.meta.url));
const condition = { provider: "the csrf token binds the write to the signed-in account", mismatch: 403 } as const;
const withCondition = (source: { readonly operations: { readonly sendMessage: object } }) => ({ ...source, operations: { ...source.operations, sendMessage: { ...source.operations.sendMessage, condition } } });
const recipe: CompiledRecipe = Result.getOrThrow(validateRecipe(new TextEncoder().encode(JSON.stringify(withCondition(JSON.parse(new TextDecoder().decode(fixture)))))));
const unconditioned: CompiledRecipe = Result.getOrThrow(validateRecipe(fixture));
const cases: ReadonlyArray<ReplayCase> = Result.getOrThrow(validateCases(readFileSync(new URL("../format/fixture-cases.json", import.meta.url)), recipe)).cases;
const caseOf = (id: string) => {
  const found = cases.find((replayCase) => replayCase.id === id);
  if (found === undefined) throw new Error(`The fixture holds no case ${id}.`);
  return found;
};

const context: RecipeContext = { account: session.account, device: "device-1", generation: 1, subject: "me" };
const compiled = Result.getOrThrow(compileRecipe(recipe, context));

const scratch = async <A>(use: (file: string) => Promise<A>) => {
  const directory = await mkdtemp(path.join(tmpdir(), "ownmcp-recipe-test-"));
  try {
    return await use(path.join(directory, "dispatch.sqlite"));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
};

const bodyOf = (sent: string | undefined): RecordedBody | undefined => {
  if (sent === undefined) return undefined;
  try {
    return { kind: "json", value: JSON.parse(sent) };
  } catch {
    return { kind: "form", fields: [...new URLSearchParams(sent)].map(([name, value]) => ({ name, value })) };
  }
};

const transformOf = (cookie: string) => [...recipe.origins.values()].flatMap(({ derived }) => Object.values(derived)).find((value) => value.cookie === cookie)?.transform ?? "raw";
const unquote = (value: string) => (value.length >= 2 && value.startsWith('"') && value.endsWith('"') ? value.slice(1, -1) : value);

const methods = ["GET", "POST", "PUT", "PATCH", "DELETE"] as const;

const recorded = (replayCase: ReplayCase) => {
  let next = 0;
  const sent: SessionRequest[] = [];
  const answer = (request: SessionRequest) =>
    Effect.suspend(() => {
      sent.push(request);
      const cookies = Object.fromEntries(
        Object.entries(request.cookieHeaders ?? {}).map(([header, cookie]) => {
          const value = replayCase.cookies?.[cookie] ?? "";
          return [header, transformOf(cookie) === "unquote" ? unquote(value) : value];
        }),
      );
      const method = methods.find((known) => known === request.method);
      const exchange = replayCase.exchanges[next];
      next += 1;
      const concrete = method === undefined ? undefined : { method, url: request.url, headers: { ...request.headers, ...cookies }, body: bodyOf(request.body) };
      if (exchange === undefined || concrete === undefined || !matches(exchange.request, concrete)) return Effect.die(new Error(`The request ${JSON.stringify(concrete)} is not the recorded exchange ${next - 1} of ${replayCase.id}.`));
      const { reply } = exchange;
      if (reply === undefined) return Effect.fail(new ReplyLost({ operation: request.operation }));
      const body = "text" in reply ? reply.text : "json" in reply ? JSON.stringify(reply.json) : "";
      return Effect.succeed<SessionReply>({ status: reply.status, headers: reply.headers ?? {}, body });
    });
  const executor: Executor = { prepare: () => Effect.void, read: answer, write: answer };
  return { executor, sent: () => [...sent] };
};

const dispatcherOf = (journal: Journal, executor: Executor, tools = compiled) =>
  makeDispatcher<never>(journal, tools.limits, always, tools.bindings, session).pipe(
    Effect.provideService(ExecutorLease, fixedLease(executor)),
    Effect.provide(Layer.mergeAll(Digest.layerWebCrypto, layerZones)),
  );

type Called = { readonly result: Json } | { readonly error: unknown };

const called = (journal: Journal, executor: Executor, tool: string, input: Json, tools = compiled) =>
  Effect.gen(function* () {
    const dispatcher = yield* dispatcherOf(journal, executor, tools);
    const result = yield* Effect.result(dispatcher.dispatch({ tool, input }));
    return Result.isSuccess(result) ? { result: result.success } : { error: toToolResult(result.failure)._meta[errorMeta].class };
  });

const sentWith = (replayCase: ReplayCase, input: Json = replayCase.input ?? {}, tools = compiled) =>
  scratch((file) =>
    runAt(
      withJournal(
        file,
        (journal) =>
          Effect.gen(function* () {
            const origin = recorded(replayCase);
            const outcome: Called = yield* called(journal, origin.executor, replayCase.tool, input, tools);
            const claims = (yield* journal.claims).map(({ state, outcome: settled }) => `${state} ${settled ?? "open"}`);
            return { outcome, sent: origin.sent().length, claims, subjects: origin.sent().flatMap(({ subject }) => (subject === undefined ? [] : [subject])) };
          }),
        { generation: "fresh" },
      ),
    ),
  );

const replayed = async (replayCase: ReplayCase, input: Json = replayCase.input ?? {}, tools = compiled) => {
  const { outcome, sent, claims } = await sentWith(replayCase, input, tools);
  return { outcome, sent, claims };
};

const withoutLastReply = (replayCase: ReplayCase): ReplayCase => ({
  ...replayCase,
  exchanges: replayCase.exchanges.map((exchange, index) => (index === replayCase.exchanges.length - 1 ? { request: exchange.request } : exchange)),
});

describe("the core replay of the fixture recipe", () => {
  test("each recorded case gives the caller's own expectation through the compiled bindings", async () => {
    const firstContinuation = continuationOf("listConversations", { account: context.account, device: context.device, generation: context.generation, input: { limit: 2 }, cursor: "p2" });
    const observed = {
      signedIn: await replayed(caseOf("signed-in")),
      signedOut: await replayed(caseOf("signed-out")),
      redirected: await replayed(caseOf("redirected")),
      ada: await replayed(caseOf("ada")),
      bob: await replayed(caseOf("bob")),
      firstPage: await replayed(caseOf("first-page")),
      secondPage: await replayed(caseOf("second-page"), { limit: 2, continuation: firstContinuation }),
      details: await replayed(caseOf("two-details")),
      hello: await replayed(caseOf("hello")),
    };
    const read = (outcome: Called, sent: number) => ({ outcome, sent, claims: [`settled ${"error" in outcome ? "rejected" : "committed"}`] });
    expect(observed).toEqual({
      signedIn: read({ result: { id: "me" } }, 1),
      signedOut: read({ error: "SignedOut" }, 1),
      redirected: read({ error: "Redirected" }, 1),
      ada: read({ result: { id: "c1", title: "Ada" } }, 2),
      bob: read({ result: { id: "c2", title: "Bob" } }, 2),
      firstPage: read({ result: { items: [{ id: "c1" }, { id: "c2" }], continuation: firstContinuation } }, 1),
      secondPage: read({ result: { items: [{ id: "c3" }] } }, 1),
      details: read({ result: [{ id: "c1", title: "Ada" }, { id: "c2", title: "Bob" }] }, 3),
      hello: { outcome: { result: { id: "m1" } }, sent: 3, claims: ["settled committed"] },
    });
  });

  test("a missing reply leaves a read rejected and a write maybe committed, and both answer OutcomeUnknown", async () => {
    const observed = { read: await replayed(withoutLastReply(caseOf("ada"))), write: await replayed(withoutLastReply(caseOf("hello"))) };
    expect(observed).toEqual({
      read: { outcome: { error: "OutcomeUnknown" }, sent: 2, claims: ["settled rejected"] },
      write: { outcome: { error: "OutcomeUnknown" }, sent: 3, claims: ["dispatched maybe_committed"] },
    });
  });

  test("a write whose committed predicate matches but whose reply misses the projected id settles committed and answers UpstreamChanged", async () => {
    const hello = caseOf("hello");
    const unreadable: ReplayCase = {
      ...hello,
      exchanges: hello.exchanges.map((exchange, index) => (index === 2 && exchange.reply !== undefined ? { ...exchange, reply: { status: 200, json: { token: "t1" } } } : exchange)),
    };
    expect(await replayed(unreadable)).toEqual({ outcome: { error: "UpstreamChanged" }, sent: 3, claims: ["settled committed"] });
  });

  test("a write whose committed predicate does not match its 2xx reply ends unknown", async () => {
    const hello = caseOf("hello");
    const changed: ReplayCase = {
      ...hello,
      exchanges: hello.exchanges.map((exchange, index) => (index === 2 && exchange.reply !== undefined ? { ...exchange, reply: { status: 200, json: { id: "m1", token: "other" } } } : exchange)),
    };
    expect(await replayed(changed)).toEqual({ outcome: { error: "OutcomeUnknown" }, sent: 3, claims: ["dispatched maybe_committed"] });
  });
});

describe("the write condition", () => {
  test("a write with a condition carries its provider and mismatch status, and the mismatch status rejects it as SessionChanged", async () => {
    const hello = caseOf("hello");
    const mismatched: ReplayCase = { ...hello, exchanges: hello.exchanges.map((exchange, index) => (index === 2 ? { ...exchange, reply: { status: 403, json: { token: "t1" } } } : exchange)) };
    const observed = { sent: await sentWith(hello), mismatched: await sentWith(mismatched) };
    expect(observed).toEqual({
      sent: { outcome: { result: { id: "m1" } }, sent: 3, claims: ["settled committed"], subjects: [condition] },
      mismatched: { outcome: { error: "SessionChanged" }, sent: 3, claims: ["settled rejected"], subjects: [condition] },
    });
  });

  test("a recipe with a write that declares no condition does not compile and names the operation's condition", () => {
    expect(compileRecipe(unconditioned, context)).toEqual(Result.fail<CompileFailure>({ _tag: "ConditionMissing", pointers: ["/operations/sendMessage/condition"] }));
  });

  test("a write without a condition is refused before its claim and sends nothing", async () => {
    const tools = Result.getOrThrow(compileTools(unconditioned, context));
    expect(await sentWith(caseOf("hello"), caseOf("hello").input ?? {}, tools)).toEqual({ outcome: { error: "UpstreamChanged" }, sent: 0, claims: [], subjects: [] });
  });
});

describe("cursor continuations", () => {
  test("a continuation bound to another generation is CursorExpired, and the bare cursor form is InputInvalid, both with no claim and no request", async () => {
    const stale = continuationOf("listConversations", { account: context.account, device: context.device, generation: context.generation - 1, input: { limit: 2 }, cursor: "p2" });
    const observed = [await replayed(caseOf("second-page"), { limit: 2, continuation: stale }), await replayed(caseOf("second-page"), { limit: 2, continuation: "listConversations:p2" })];
    expect(observed).toEqual([
      { outcome: { error: "CursorExpired" }, sent: 0, claims: [] },
      { outcome: { error: "InputInvalid" }, sent: 0, claims: [] },
    ]);
  });
});

describe("role values that leave the declared route", () => {
  test("a lookup or list value that would move the request off its route is OriginDenied with no handoff of the next role", async () => {
    const hostile = (id: string, replayCase: ReplayCase): ReplayCase => ({
      ...replayCase,
      exchanges: replayCase.exchanges.slice(0, 1).map((exchange) => ({ ...exchange, reply: replayCase.id === "ada" ? { status: 200, json: { match: { id } } } : { status: 200, json: { items: [{ id: "c1" }, { id }] } } })),
    });
    const observed = await Promise.all(["..", "."].flatMap((id) => [replayed(hostile(id, caseOf("ada"))), replayed(hostile(id, caseOf("two-details")))]));
    const denied = { outcome: { error: "OriginDenied" }, sent: 1, claims: ["settled rejected"] };
    expect(observed).toEqual([denied, denied, denied, denied]);
  });
});

describe("the compiled admission vector", () => {
  test("a call reserves the summary's class sums, route units and day units before its first request", async () => {
    const reserved = (tool: string, replayCase: ReplayCase) =>
      scratch((file) =>
        runAt(
          withJournal(
            file,
            (journal) =>
              Effect.gen(function* () {
                const origin = recorded(replayCase);
                const reached = yield* Deferred.make<void>();
                const opened = yield* Deferred.make<void>();
                const paused: Executor = { ...origin.executor, read: (request) => Effect.andThen(Effect.andThen(Deferred.succeed(reached, undefined), Deferred.await(opened)), origin.executor.read(request)) };
                const running = yield* Effect.forkChild(called(journal, paused, tool, replayCase.input ?? {}));
                yield* Deferred.await(reached);
                const summary = Result.getOrThrow(summarizeTool(recipe, tool));
                const budget = (name: string) => budgetOf({ classWindow: periodWindow(recipe.document.limits.classes[name]?.window ?? "utcDay"), routeLimit: 30 });
                const route = Object.keys(summary.cost.routes)[0] ?? "";
                const balances = yield* Effect.forEach(Object.keys(summary.cost.classes), (name) => Effect.orDie(journal.balances(session.account, budget(name), { class: name, route })));
                const spent = {
                  classes: Object.fromEntries(Object.keys(summary.cost.classes).map((name, index) => [name, balances[index]?.class.spent])),
                  routes: { [route]: balances[0]?.route.spent },
                  day: balances[0]?.day.spent,
                };
                yield* Deferred.succeed(opened, undefined);
                yield* Fiber.join(running);
                return { spent, cost: summary.cost };
              }),
            { generation: "fresh" },
          ),
        ),
      );
    const observed = [await reserved("send_message", caseOf("hello")), await reserved("list_conversation_details", caseOf("two-details"))];
    expect(observed.map(({ spent }) => spent)).toEqual(observed.map(({ cost }) => cost));
    expect(observed.map(({ cost }) => cost)).toEqual([
      { classes: { read: 2, message: 2 }, routes: { api: 3 }, day: 3 },
      { classes: { read: 3 }, routes: { api: 3 }, day: 3 },
    ]);
  });
});
