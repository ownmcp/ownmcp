import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { errorMeta, toToolResult } from "@ownmcp.dev/contracts/errors";
import { type Coverage, type Exchange, type ReplayCase, validateCases } from "@ownmcp.dev/format/cases";
import { type CompiledRecipe, validateRecipe } from "@ownmcp.dev/format/document";
import { advance, type Sequence } from "@ownmcp.dev/format/evidence";
import { partNames } from "@ownmcp.dev/format/parts";
import { type CallVerdict, pageCodec, runCase } from "@ownmcp.dev/format/replay";
import { summarizeTool } from "@ownmcp.dev/format/summary";
import { Deferred, Effect, Fiber, Layer, Logger, Option, Result, Schema, type Scope } from "effect";
import { Digest } from "effect/crypto";
import { makeDispatcher, settingsOf } from "./dispatcher.ts";
import { type Executor, ExecutorLease, fixedLease, type Proof, type SessionReply, type SessionRequest, SessionUnavailable } from "./executor.ts";
import { type Journal } from "./journal.ts";
import { answerOf, fenceOf, type Held, MirrorAnswers } from "./mirror-answers.ts";
import { MirrorPages } from "./mirror-pages.ts";
import { type CompileFailure, type CompiledTools, compileRecipe, compileTools, type RecipeContext } from "./recipe.ts";
import { people } from "../format/test/people.ts";
import { layerZones } from "./schedule.ts";
import { always, fencedBy, grantedFor, principal, session } from "./test/dispatch.ts";
import { advance as elapse, budgetOf, runAt, start, withJournal } from "./test/journal-store.ts";
import { recorded } from "./test/recorded.ts";
import { outputOf, type ToolDefinition } from "./tool.ts";
import { periodWindow } from "./windows.ts";

type Json = Schema.Json;
const isRecord = (value: Json | undefined): value is Schema.JsonObject => typeof value === "object" && value !== null && !Array.isArray(value);
type Operation = { readonly request?: { readonly query?: ReadonlyArray<object>; readonly body?: object; readonly headers?: object; readonly slots?: object }; readonly [name: string]: unknown };
type Source = { readonly auth: object; readonly limits: { readonly routes: object; readonly accountPerDay: number }; readonly operations: { readonly [id: string]: Operation }; readonly tools: { readonly [name: string]: object } };

const site = new URL("../../fixtures/site/recipe/", import.meta.url);
const source: Source = JSON.parse(readFileSync(new URL("recipe.json", site), "utf8"));
const validated = (document: Source): CompiledRecipe => Result.getOrThrow(validateRecipe(new TextEncoder().encode(JSON.stringify(document))));
const recipe = validated(source);
const unconditioned = validated({
  ...source,
  operations: Object.fromEntries(Object.entries(source.operations).map(([id, operation]) => [id, Object.fromEntries(Object.entries(operation).filter(([name]) => name !== "condition"))])),
});
const withOperation = (id: string, change: (operation: Operation) => Operation): Source => ({
  ...source,
  operations: { ...source.operations, [id]: change(source.operations[id] ?? {}) },
});
const accountSent = (operation: Operation): Operation => ({
  ...operation,
  path: `/accounts/{subject}${String(operation["path"])}`,
  request: { ...operation.request, slots: { ...operation.request?.slots, subject: { from: "binding", value: "subject" } } },
});
const unmapped = validated({ ...source, auth: { ...source.auth, errors: [{ status: 401, error: "SignedOut" }] } });
const withErrors = (errors: ReadonlyArray<{ readonly status: number; readonly error: string }>, refusing: ReadonlyArray<number> = [409, 429, 999]) =>
  validated({
    ...withOperation("sendMessage", (operation) => ({
      ...operation,
      outcomes: Array.isArray(operation["outcomes"]) ? operation["outcomes"].map((outcome: { readonly outcome: string }) => (outcome.outcome === "zeroEffect" ? { ...outcome, status: refusing } : outcome)) : [],
    })),
    auth: { ...source.auth, errors },
  });
const checkpointed = validated({ ...source, auth: { ...source.auth, checkpoint: [{ text: "Verify it is you" }, { selector: "#/challenge" }] } });
const located = validated({ ...source, auth: { ...source.auth, checkpoint: [{ location: "/checkpoint/" }] } });
const cases: ReadonlyArray<ReplayCase> = Result.getOrThrow(validateCases(readFileSync(new URL("cases.json", site)), recipe)).cases;
const open = new URL("../../fixtures/site/open/", import.meta.url);
const openRecipe = Result.getOrThrow(validateRecipe(readFileSync(new URL("recipe.json", open))));
const openCases: ReadonlyArray<ReplayCase> = Result.getOrThrow(validateCases(readFileSync(new URL("cases.json", open)), openRecipe)).cases;
const caseOf = (tool: string, id: string) => {
  const found = cases.find((replayCase) => replayCase.tool === tool && replayCase.id === id);
  if (found === undefined) throw new Error(`The fixture holds no case ${tool}/${id}.`);
  return found;
};

const contextOf = (replayCase: ReplayCase): RecipeContext => ({
  account: replayCase.binding?.account ?? "",
  device: replayCase.binding?.device ?? "",
  generation: replayCase.binding?.generation ?? 0,
  subject: replayCase.binding?.subject,
});
const context: RecipeContext = { account: "a", device: "", generation: 0, subject: "a" };
const cursorPaging = { kind: "cursor", next: "#/next", slot: "cursor" } as const;
const continuationAt = (generation: number) => {
  const issued = Result.getOrThrow(pageCodec.issue("listConversations", cursorPaging, { ...context, generation }, { limit: 2 }, { next: "2", request: { url: "http://127.0.0.1:8787/api/conversations?limit=2" } }));
  if (issued === undefined) throw new Error("The codec issued no continuation for a next cursor.");
  return issued;
};
const compiled = Result.getOrThrow(compileRecipe(recipe, context));

const scratch = async <A>(use: (file: string) => Promise<A>) => {
  const directory = await mkdtemp(path.join(tmpdir(), "ownmcp-recipe-test-"));
  try {
    return await use(path.join(directory, "dispatch.sqlite"));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
};

const grantedTools = (tools: CompiledTools) =>
  fencedBy(Effect.succeed(grantedFor(Object.fromEntries(Object.entries(tools.bindings).map(([name, binding]) => [name, binding?.task.kind === "tokenThenWrite" ? "write" : "read"])))));

const recordingPages = () => {
  const sequences = new Map<string, Sequence>();
  const coverage: Coverage[] = [];
  let filled = 0;
  const pages = MirrorPages.of({
    paged: (_, fill) =>
      Effect.sync(() => {
        filled += 1;
        const covered = advance(sequences, fill.page);
        if (covered !== undefined) coverage.push(covered);
      }),
  });
  return { pages, coverage: (): ReadonlyArray<Coverage> => [...coverage], filled: () => filled };
};

const dispatcherOf = (journal: Journal, executor: Executor, tools: CompiledTools = compiled, pages = recordingPages().pages) =>
  makeDispatcher<never>(journal, settingsOf(tools.limits, always), tools.bindings, { ...session, authorities: grantedTools(tools) }).pipe(
    Effect.provideService(ExecutorLease, fixedLease(executor)),
    Effect.provideService(MirrorPages, pages),
    Effect.provide(Layer.mergeAll(Digest.layerWebCrypto, layerZones)),
  );

type Called = { readonly result: Json } | { readonly error: unknown };

const classOf = (result: Result.Result<Json, Parameters<typeof toToolResult>[0]>): Called =>
  Result.isSuccess(result) ? { result: result.success } : { error: toToolResult(result.failure)._meta[errorMeta].class };

const inJournal = <A, E>(use: (journal: Journal) => Effect.Effect<A, E, Scope.Scope>) => scratch((file) => runAt(withJournal(file, use, { generation: "fresh" })));

const sentWith = (replayCase: ReplayCase, input: Json = replayCase.input ?? {}, tools = compiled) =>
  inJournal((journal) =>
    Effect.gen(function* () {
      const origin = recorded(replayCase);
      const dispatcher = yield* dispatcherOf(journal, origin.executor, tools);
      const outcome = classOf(yield* Effect.result(Effect.map(dispatcher.dispatch({ tool: replayCase.tool, input }), ({ value }) => value)));
      const claims = (yield* journal.claims).map(({ state, outcome: settled }) => `${state} ${settled ?? "open"}`);
      return { outcome, sent: origin.sent().length, claims, subjects: origin.sent().flatMap(({ subject }) => (subject === undefined ? [] : [subject])) };
    }),
  );

const replayed = async (replayCase: ReplayCase, input: Json = replayCase.input ?? {}, tools = compiled) => {
  const { outcome, sent, claims } = await sentWith(replayCase, input, tools);
  return { outcome, sent, claims };
};

const withReply = (replayCase: ReplayCase, index: number, reply: Exchange["reply"]): ReplayCase => ({
  ...replayCase,
  exchanges: replayCase.exchanges.map((exchange, at) => (at === index && "request" in exchange ? (reply === undefined ? { request: exchange.request } : { ...exchange, reply }) : exchange)),
});

const fits = (codec: Schema.Codec<unknown, unknown>, value: Json) => Result.isSuccess(Schema.decodeUnknownResult(Schema.toCodecJson(codec), { onExcessProperty: "error" })(value));

const definitionOf = (tools: CompiledTools, name: string): ToolDefinition => {
  const definition = tools.definitions.find((candidate) => candidate.name === name);
  if (definition === undefined) throw new Error(`The compiled recipe defines no tool ${name}.`);
  return definition;
};

const coreCalls = (replayCase: ReplayCase, source = recipe) =>
  inJournal((journal) =>
    Effect.gen(function* () {
      const origin = recorded(replayCase);
      const tools = Result.getOrThrow(compileRecipe(source, contextOf(replayCase)));
      const definition = definitionOf(tools, replayCase.tool);
      const recording = recordingPages();
      const dispatcher = yield* dispatcherOf(journal, origin.executor, tools, recording.pages);
      const writes = tools.bindings[replayCase.tool]?.task.kind === "tokenThenWrite";
      const calls: CallVerdict[] = [];
      const published: Array<{ readonly call: number; readonly side: "input" | "output"; readonly fits: boolean }> = [];
      let previous: Json | undefined;
      for (const step of [replayCase, ...(replayCase.then ?? [])]) {
        const continuation = "follow" in step && step.follow === true ? (isRecord(previous) ? previous["continuation"] : undefined) : step.continuation;
        const given = step.input ?? replayCase.input;
        const input = continuation === undefined || !isRecord(given) ? given : { ...given, continuation };
        published.push({ call: calls.length, side: "input", fits: fits(definition.input, input) });
        const result = yield* Effect.result(Effect.map(dispatcher.dispatch({ tool: replayCase.tool, input }), ({ value }) => value));
        if (Result.isSuccess(result)) published.push({ call: calls.length, side: "output", fits: fits(outputOf(definition), result.success) });
        previous = Result.isSuccess(result) ? result.success : undefined;
        const write = writes ? (yield* journal.claims).at(-1)?.outcome ?? undefined : undefined;
        calls.push({
          outcome: Result.isSuccess(result) ? { _tag: "result", value: result.success } : { _tag: "error", error: toToolResult(result.failure)._meta[errorMeta].class },
          write: write === null ? undefined : write,
        });
      }
      return { calls, published, exchanges: origin.sent().length, strays: origin.strays(), coverage: recording.coverage(), filled: recording.filled() };
    }),
  );

const coreRuns = new Map<ReplayCase, ReturnType<typeof coreCalls>>();
const coreRunOf = (replayCase: ReplayCase) => {
  const run = coreRuns.get(replayCase) ?? coreCalls(replayCase);
  coreRuns.set(replayCase, run);
  return run;
};
const named = cases.map((replayCase) => [`${replayCase.tool}/${replayCase.id}`, replayCase] as const);

describe("the core replay of the fixture site recipe", () => {
  test("the fixture holds 44 recorded cases under distinct names", () => {
    expect(new Set(named.map(([name]) => name)).size).toBe(44);
  });

  test.each(named)("the recorded case %s gives the format replay's verdicts through the compiled bindings, with every exchange used once", async (_, replayCase) => {
    const format = await Effect.runPromise(runCase(recipe, replayCase));
    const core = await coreRunOf(replayCase);
    expect({ passed: format.passed, calls: JSON.parse(JSON.stringify(core.calls)), exchanges: core.exchanges, strays: core.strays }).toEqual({
      passed: true,
      calls: format.calls,
      exchanges: replayCase.exchanges.length,
      strays: [],
    });
  });

  test.each([
    ["no error", []],
    ["RateLimited", [{ status: 429, error: "RateLimited" }]],
    ["Cooldown", [{ status: 429, error: "Cooldown" }]],
    ["RequestDenied", [{ status: 429, error: "RequestDenied" }]],
  ])("a 429 that the recipe maps to %s gives Cooldown for a read and for a rejected write, in the format replay and through the compiled bindings", async (_, errors) => {
    const mapping = validated({ ...source, auth: { ...source.auth, errors } });
    const answered = async (replayCase: ReplayCase) => {
      const [format, core] = [await Effect.runPromise(runCase(mapping, replayCase)), await coreCalls(replayCase, mapping)];
      return { format: JSON.parse(JSON.stringify(format.calls)), core: JSON.parse(JSON.stringify(core.calls)) };
    };
    const [read, write] = [await answered(withReply(caseOf("get_conversation", "found"), 0, { status: 429 })), await answered(caseOf("send_message", "rate-limited"))];
    const outcome = { _tag: "error", error: "Cooldown" };
    expect({ read, write }).toEqual({
      read: { format: [{ outcome }], core: [{ outcome }] },
      write: { format: [{ outcome, write: "rejected" }], core: [{ outcome, write: "rejected" }] },
    });
  });

  test.each([
    ["no error", [], "RequestDenied"],
    ["RequestDenied", [{ status: 999, error: "RequestDenied" }], "RequestDenied"],
    ["SignedOut", [{ status: 999, error: "SignedOut" }], "RequestDenied"],
    ["UpstreamChanged", [{ status: 999, error: "UpstreamChanged" }], "RequestDenied"],
    ["Cooldown", [{ status: 999, error: "Cooldown" }], "Cooldown"],
    ["RateLimited", [{ status: 999, error: "RateLimited" }], "Cooldown"],
  ])("a 999 that the recipe maps to %s gives the same error for a read and for a rejected write, in the format replay and through the compiled bindings", async (_, errors, error) => {
    const mapping = withErrors(errors);
    const answered = async (replayCase: ReplayCase) => {
      const [format, core] = [await Effect.runPromise(runCase(mapping, replayCase)), await coreCalls(replayCase, mapping)];
      return { format: JSON.parse(JSON.stringify(format.calls)), core: JSON.parse(JSON.stringify(core.calls)) };
    };
    const read = await answered(withReply(caseOf("get_conversation", "found"), 0, { status: 999 }));
    const write = await answered(withReply(caseOf("send_message", "committed"), 2, { status: 999, json: { applied: false, token: "t-1" } }));
    const outcome = { _tag: "error", error };
    expect({ read, write }).toEqual({
      read: { format: [{ outcome }], core: [{ outcome }] },
      write: { format: [{ outcome, write: "rejected" }], core: [{ outcome, write: "rejected" }] },
    });
  });

  test("a session reply with the text of a checkpoint gives AccountCheckpoint, Cooldown with the status 429 and RequestDenied with the status 999, in the format replay and through the compiled bindings", async () => {
    const answered = async (status: number) => {
      const replayCase = withReply(caseOf("whoami", "signed-in"), 0, { status, text: "Verify it is you" });
      const calls = [(await Effect.runPromise(runCase(checkpointed, replayCase))).calls, (await coreCalls(replayCase, checkpointed)).calls];
      return calls.flat().map(({ outcome }) => (outcome._tag === "error" ? outcome.error : outcome.value));
    };
    expect({ checkpoint: await answered(403), limited: await answered(429), denied: await answered(999) }).toEqual({
      checkpoint: ["AccountCheckpoint", "AccountCheckpoint"],
      limited: ["Cooldown", "Cooldown"],
      denied: ["RequestDenied", "RequestDenied"],
    });
  });

  test("each recorded case gives the caller's own expectation through the compiled bindings", async () => {
    const firstContinuation = continuationAt(context.generation);
    const observed = {
      signedIn: await replayed(caseOf("whoami", "signed-in")),
      signedOut: await replayed(caseOf("whoami", "signed-out")),
      redirected: await replayed(caseOf("whoami", "redirected")),
      pat: await replayed(caseOf("read_conversation", "pat")),
      firstPage: await replayed(caseOf("list_conversations", "first-page")),
      details: await replayed(caseOf("list_conversation_details", "two-details")),
      committed: await replayed(caseOf("send_message", "committed")),
    };
    const read = (outcome: Called, sent: number) => ({ outcome, sent, claims: [`settled ${"error" in outcome ? "rejected" : "committed"}`] });
    const titled = (id: string, title: string) => expect.objectContaining({ id, title });
    expect(observed).toEqual({
      signedIn: read({ result: { id: "a" } }, 1),
      signedOut: read({ error: "SignedOut" }, 1),
      redirected: read({ error: "Redirected" }, 1),
      pat: read({ result: titled("c-1", "Pat and Ada") }, 2),
      firstPage: read({ result: { items: [{ id: "c-1", title: "Pat and Ada" }, { id: "c-2", title: "Lee and Ada" }], continuation: firstContinuation } }, 1),
      details: read({ result: { items: [titled("c-1", "Pat and Ada"), titled("c-2", "Lee and Ada")] } }, 3),
      committed: { outcome: { result: { id: "c-1-m4" } }, sent: 3, claims: ["settled committed"] },
    });
  });

  test("5,000 messages in one conversation or over two details pass, and 5,001 give ResultTooLarge", async () => {
    const conversation = (id: string, count: number) => ({
      status: 200,
      json: { account: "a", conversation: { id, title: "Long", messages: Array.from({ length: count }, (_, index) => ({ id: `${id}-m${index}`, text: "", sentAt: "", direction: null })) } },
    });
    const rowsIn = ({ outcome }: { readonly outcome: Called }) => {
      if ("error" in outcome) return outcome.error;
      const items = isRecord(outcome.result) && Array.isArray(outcome.result["items"]) ? outcome.result["items"] : [outcome.result];
      return items.flatMap((item) => (isRecord(item) && Array.isArray(item["messages"]) ? item["messages"] : [])).length;
    };
    const single = async (count: number) => rowsIn(await replayed(withReply(caseOf("read_conversation", "pat"), 1, conversation("c-1", count))));
    const details = async (count: number) => rowsIn(await replayed(withReply(withReply(caseOf("list_conversation_details", "two-details"), 1, conversation("c-1", 2_500)), 2, conversation("c-2", count - 2_500))));
    expect({ exact: [await single(5_000), await details(5_000)], above: [await single(5_001), await details(5_001)] }).toEqual({ exact: [5_000, 5_000], above: ["ResultTooLarge", "ResultTooLarge"] });
  });

  test("a list with details names the author of each message in each detail", async () => {
    const observed = await inJournal((journal) =>
      Effect.gen(function* () {
        const dispatcher = yield* dispatcherOf(journal, recorded(caseOf("list_conversation_details", "two-details")).executor);
        const { observation } = yield* dispatcher.dispatch({ tool: "list_conversation_details", input: {} });
        return (observation?.rows ?? []).map(({ key, attribution }) => [key, attribution.author]);
      }),
    );
    const authorsOf = (conversation: string, id: string, name: string) => [
      [`${conversation}-m1`, { id, name }],
      [`${conversation}-m2`, { id: "a", name: "Ada" }],
      [`${conversation}-m3`, { id, name: null }],
    ];
    expect(observed).toEqual([...authorsOf("c-1", "p-1", "Pat"), ...authorsOf("c-2", "p-2", "Lee")]);
  });

  test("a missing reply leaves a read rejected with NetworkUnavailable and a write maybe committed with OutcomeUnknown", async () => {
    const pat = caseOf("read_conversation", "pat");
    const committed = caseOf("send_message", "committed");
    const observed = { read: await replayed(withReply(pat, 1, undefined)), write: await replayed(withReply(committed, 2, undefined)) };
    expect(observed).toEqual({
      read: { outcome: { error: "NetworkUnavailable" }, sent: 2, claims: ["settled rejected"] },
      write: { outcome: { error: "OutcomeUnknown" }, sent: 3, claims: ["dispatched maybe_committed"] },
    });
  });

  test("a write whose committed predicate matches but whose reply misses the projected id settles committed, answers OutcomeUnknown and leaves one warning with its tool and operation", async () => {
    const unreadable = withReply(caseOf("send_message", "committed"), 2, { status: 201, json: { account: "a", conversationId: "c-1", token: "t-1" } });
    const logged: Array<unknown> = [];
    const logger = Logger.layer([Logger.make(({ logLevel, message }) => void logged.push([logLevel, message]))]);
    const observed = await inJournal((journal) =>
      Effect.gen(function* () {
        const dispatcher = yield* dispatcherOf(journal, recorded(unreadable).executor);
        const outcome = classOf(yield* Effect.result(Effect.map(dispatcher.dispatch({ tool: "send_message", input: unreadable.input ?? {} }), ({ value }) => value)));
        return { outcome, claims: (yield* journal.claims).map(({ state, outcome: settled }) => `${state} ${settled ?? "open"}`) };
      }).pipe(Effect.provide(logger)),
    );
    expect({ ...observed, logged }).toEqual({
      outcome: { error: "OutcomeUnknown" },
      claims: ["settled committed"],
      logged: [["Warn", ["The integration cannot read the reply to sendMessage of the tool send_message, so it needs a repair."]]],
    });
  });

  test("a write whose committed predicate does not match its 2xx reply ends unknown", async () => {
    const changed = withReply(caseOf("send_message", "committed"), 2, { status: 201, json: { account: "a", conversationId: "c-1", messageId: "c-1-m4", token: "other" } });
    expect(await replayed(changed)).toEqual({ outcome: { error: "OutcomeUnknown" }, sent: 3, claims: ["dispatched maybe_committed"] });
  });
});

describe("the published codecs of the fixture site recipe's tools", () => {
  test.each(named)("the recorded case %s calls its tool with an input the tool's input codec takes, and each value the dispatcher returns fits the tool's output codec", async (_, replayCase) => {
    const { published } = await coreRunOf(replayCase);
    expect(published).toEqual(
      [replayCase, ...(replayCase.then ?? [])].flatMap((step, call) => [{ call, side: "input" as const, fits: true }, ...("result" in step.expect ? [{ call, side: "output" as const, fits: true }] : [])]),
    );
  });

  test("each of the 10 tools publishes a closed object input, a continuation on the paged tools alone, and an object result", () => {
    const { definitions } = Result.getOrThrow(compileRecipe(recipe, context));
    const documentOf = (codec: Schema.Top) => Schema.toJsonSchemaDocument(codec, { onExcessProperty: "error" }).schema;
    const published = Object.fromEntries(
      definitions.map(({ name, input, output }) => {
        const { type, properties, additionalProperties } = documentOf(input);
        return [name, { input: type, additionalProperties, continuation: typeof properties === "object" && properties !== null && "continuation" in properties, output: documentOf(output).type }];
      }),
    );
    const tool = (continuation: boolean) => ({ input: "object", additionalProperties: false, continuation, output: "object" });
    expect(published).toEqual({
      whoami: tool(false),
      get_conversation: tool(false),
      read_conversation: tool(false),
      list_conversations: tool(true),
      list_messages: tool(true),
      list_conversation_details: tool(false),
      send_message: tool(false),
      post_message: tool(false),
      send_transport: tool(false),
      read_receipt: tool(false),
    });
  });

  test("an empty input passes only the input codecs of the tools without a required field", () => {
    const { definitions } = Result.getOrThrow(compileRecipe(recipe, context));
    const taking = definitions.filter(({ input }) => Result.isSuccess(Schema.decodeUnknownResult(input)({}, { onExcessProperty: "error" }))).map(({ name }) => name);
    expect(taking).toEqual(["whoami", "list_conversations", "list_conversation_details"]);
  });

  test("each tool's input codec takes its recorded input and refuses it with an extra principal, owner, subject or scope field", () => {
    const { definitions } = Result.getOrThrow(compileRecipe(recipe, context));
    const observed = Object.fromEntries(
      definitions.map(({ name, input }) => {
        const given = cases.find((replayCase) => replayCase.tool === name)?.input ?? {};
        const taken = ["principal", "owner", "subject", "scope"].filter((field) => isRecord(given) && fits(input, { ...given, [field]: "owner" }));
        return [name, { given: fits(input, given), taken }];
      }),
    );
    expect(observed).toEqual(Object.fromEntries(definitions.map(({ name }) => [name, { given: true, taken: [] }])));
  });
});

describe("a rate-limited write", () => {
  const rateLimited = (id: string) =>
    inJournal((journal) =>
      Effect.gen(function* () {
        const replayCase = caseOf("send_message", id);
        const origin = recorded(replayCase);
        const dispatcher = yield* dispatcherOf(journal, origin.executor);
        const first = classOf(yield* Effect.result(Effect.map(dispatcher.dispatch({ tool: "send_message", input: replayCase.input }), ({ value }) => value)));
        const claims = (yield* journal.claims).map(({ outcome }) => outcome);
        const later = yield* Effect.result(Effect.map(dispatcher.dispatch({ tool: "send_message", input: { conversation: "c-1", text: "later" } }), ({ value }) => value));
        const waited = Result.isFailure(later) ? toToolResult(later.failure)._meta[errorMeta].nextAction : undefined;
        return { first, claims, later: waited?.kind === "wait_until" ? `${waited.untilOrigin} ${waited.until}` : (waited?.kind ?? "sent"), sent: origin.sent().length };
      }),
    );

  test("is decided by the recipe's outcome predicate: a 429 that echoes this call's token is a rejected cooldown until its Retry-After, and the other three stay unknown", async () => {
    const observed = await Promise.all(["rate-limited", "rate-limited-foreign-token", "rate-limited-tokenless", "rate-limited-bare"].map(rateLimited));
    const unknown: (typeof observed)[number] = { first: { error: "OutcomeUnknown" }, claims: ["maybe_committed"], later: "provider 2026-12-10T09:00:02.000Z", sent: 3 };
    expect(observed).toEqual([{ first: { error: "Cooldown" }, claims: ["rejected"], later: "provider 2026-12-10T09:00:02.000Z", sent: 3 }, unknown, unknown, unknown]);
  });

  test("ignores the x-effect header that the dispatcher read before", async () => {
    const bare = caseOf("send_message", "rate-limited-bare");
    const headed = withReply(bare, 2, { status: 429, headers: { "retry-after": "2", "x-effect": "none" }, text: "" });
    expect(await replayed(headed)).toEqual({ outcome: { error: "OutcomeUnknown" }, sent: 3, claims: ["dispatched maybe_committed"] });
  });
});

describe("a write that answers 409", () => {
  test("is rejected for a token that the site never issued for it, and stays unknown for a token that is already used", async () => {
    const committed = caseOf("send_message", "committed");
    const unused = withReply(committed, 2, { status: 409, json: { error: "token", applied: false, token: "t-1" } });
    const sent = committed.exchanges[2];
    const used = withReply(committed, 2, sent !== undefined && "request" in sent ? sent.repeat : undefined);
    expect([await replayed(unused), await replayed(used)]).toEqual([
      { outcome: { error: "UpstreamChanged" }, sent: 3, claims: ["settled rejected"] },
      { outcome: { error: "OutcomeUnknown" }, sent: 3, claims: ["dispatched maybe_committed"] },
    ]);
  });
});

describe("the write condition", () => {
  test("a write with a condition carries its provider and mismatch status, and the mismatch status leaves it unknown", async () => {
    const committed = caseOf("send_message", "committed");
    const mismatched = withReply(committed, 2, { status: 412, json: { error: "account-mismatch" } });
    const condition = { provider: "the site applies a write only for the account in x-account", mismatch: 412 };
    const observed = { sent: await sentWith(committed), mismatched: await sentWith(mismatched) };
    expect(observed).toEqual({
      sent: { outcome: { result: { id: "c-1-m4" } }, sent: 3, claims: ["settled committed"], subjects: [{ reply: ["account"] }, { reply: ["account"] }, condition] },
      mismatched: { outcome: { error: "OutcomeUnknown" }, sent: 3, claims: ["dispatched maybe_committed"], subjects: [{ reply: ["account"] }, { reply: ["account"] }, condition] },
    });
  });

  test("a write answered with 401 or with the mismatch status asks to check the site first and an equal call sends nothing, also when the recipe declares that they have no effect, and the format replay says the same", async () => {
    const declared = withErrors([{ status: 401, error: "SignedOut" }], [401, 409, 412]);
    const limiting = withErrors([{ status: 401, error: "Cooldown" }], [401, 409, 412]);
    const answered = async (status: number, by = declared) => {
      const replayCase = withReply(caseOf("send_message", "committed"), 2, { status, json: { applied: false, token: "t-1" } });
      const [format] = (await Effect.runPromise(runCase(by, replayCase))).calls;
      const engine = await inJournal((journal) =>
        Effect.gen(function* () {
          const origin = recorded(replayCase);
          const dispatcher = yield* dispatcherOf(journal, origin.executor, Result.getOrThrow(compileRecipe(by, context)));
          const write = Effect.map(Effect.result(Effect.map(dispatcher.dispatch({ tool: "send_message", input: replayCase.input }), ({ value }) => value)), classOf);
          const [first, equal] = [yield* write, yield* write];
          const attempts = yield* Effect.forEach(yield* journal.claims, ({ id }) => Effect.map(journal.attemptOf(id), Option.getOrUndefined));
          return { first, equal, attempts, sent: origin.sent().length };
        }),
      );
      return { format, engine };
    };
    const error = "OutcomeUnknown" as const;
    const tag = { _tag: "error" } as const;
    const unknown = { format: { outcome: { ...tag, error }, write: "maybe_committed" as const }, engine: { first: { error }, equal: { error }, attempts: [{ state: "maybe_committed" as const, retry: "check_first" as const }], sent: 3 } };
    const refused = { format: { outcome: { ...tag, error: "UpstreamChanged" as const }, write: "rejected" as const }, engine: expect.objectContaining({ first: { error: "UpstreamChanged" } }) };
    const limited = { ...unknown, engine: expect.objectContaining({ first: { error }, attempts: [expect.objectContaining({ state: "maybe_committed", retry: "check_first" })], sent: 3 }) };
    expect({ signedOut: await answered(401), limited: await answered(401, limiting), mismatched: await answered(412), refused: await answered(409) }).toEqual({ signedOut: unknown, limited, mismatched: unknown, refused });
  });

  test("a recipe with a write that declares no condition does not compile and names each operation's condition", () => {
    expect(compileRecipe(unconditioned, context)).toEqual(Result.fail<CompileFailure>({ _tag: "ConditionMissing", pointers: ["/operations/sendMessage/condition", "/operations/transportWrite/condition"] }));
  });

  test("a validated recipe with a single tool over a write does not compile and names the tool's operation", () => {
    const sendDirect = {
      ...source.operations["sendMessage"],
      request: {
        headers: { "x-csrf-token": "{csrf}", "x-account": "{subject}" },
        body: { kind: "json", value: { text: "{text}" } },
        slots: { conversation: { from: "input", field: "conversation" }, text: { from: "input", field: "text" }, csrf: { from: "auth", value: "csrf" }, subject: { from: "binding", value: "subject" } },
      },
      outcomes: [{ status: 201, equal: { "#/conversationId": { from: "input", field: "conversation" } }, outcome: "committed" }],
    };
    const document = {
      ...source,
      operations: { ...source.operations, sendDirect },
      tools: { ...source.tools, send_direct: { description: "Sends a message in one request.", task: { kind: "single", operation: "sendDirect" } } },
    };
    const direct = validated(document);
    expect(compileRecipe(direct, context)).toEqual(
      Result.fail<CompileFailure>({
        _tag: "ShapeRefused",
        tool: "send_direct",
        refusals: [{ declaration: "tools.send_direct.task", field: "operation", pointer: "/tools/send_direct/task/operation", reason: "a single tool binds a read, because the dispatcher has no write binding for a single task" }],
      }),
    );
  });

  test("a write without a condition is refused before its claim and sends nothing", async () => {
    const tools = Result.getOrThrow(compileTools(unconditioned, context));
    const committed = caseOf("send_message", "committed");
    expect(await sentWith(committed, committed.input, tools)).toEqual({ outcome: { error: "UpstreamChanged" }, sent: 0, claims: [], subjects: [] });
  });
});

describe("an integration with parts that this engine lacks", () => {
  test("is refused with the name and the place of each part", () => {
    const failure = Result.getOrThrow(Result.flip(compileRecipe(people(), context)));
    if (failure._tag !== "PartMissing") throw new Error(`The integration is refused as ${failure._tag}.`);
    expect([...new Set(failure.parts.map(({ name }) => name))].toSorted()).toEqual(["form"]);
    const places = [
      { name: "form", pointer: "/presses/apply/form" },
    ] as const;
    for (const place of places) expect(failure.parts).toContainEqual(place);
  });
});

describe("a tool with two tasks", () => {
  const sessionFor = withOperation("session", ({ subject: _, ...operation }) => ({ ...operation, path: "/session/{device}", input: { type: "object", properties: { device: { type: "string" } }, required: ["device"] }, request: { slots: { device: { from: "input", field: "device" } } } })).operations["session"] ?? {};
  const two = validated({ ...source, operations: { ...source.operations, sessionFor }, tools: { ...source.tools, whoami: { description: "Reads the account.", task: { kind: "single", operation: "session" }, given: { field: "device", task: { kind: "single", operation: "sessionFor" } } } } });
  const tools = Result.getOrThrow(compileRecipe(two, context));
  const origin = "http://127.0.0.1:8787";
  const reads = (input: Json, route: string) => replayed({ id: "either", tool: "whoami", input: {}, expect: { result: null }, exchanges: [{ request: { method: "GET", url: `${origin}${route}` }, reply: { status: 200, json: { account: { id: "a" } } } }] }, input, tools);

  test("sends the second request only if the call sets its field", async () => {
    expect([await reads({}, "/session"), await reads({ device: "d-1" }, "/session/d-1")]).toEqual([
      { outcome: { result: { id: "a" } }, sent: 1, claims: ["settled committed"] },
      { outcome: { result: { id: "a" } }, sent: 1, claims: ["settled committed"] },
    ]);
  });
});

describe("the mirror rules of the fixture site recipe", () => {
  const rulesOf = (document: CompiledRecipe) => {
    const { bindings } = Result.getOrThrow(compileRecipe(document, context));
    return Object.entries(bindings).flatMap(([tool, binding]) => ("mirror" in binding && binding.mirror !== undefined ? [{ tool, entity: binding.mirror.entity, maxAgeMs: binding.mirror.maxAgeMs, key: binding.mirror.key({ id: "c-1" }) }] : []));
  };

  test("get_conversation alone answers from the mirror, for 60 s under the key of its input id; the reads of maximum age 0 have no rule", () => {
    expect(rulesOf(recipe)).toEqual([{ tool: "get_conversation", entity: "conversation", maxAgeMs: 60_000, key: "c-1" }]);
  });

  test("a cached read without its own maximum age keeps its entity's 300 s", () => {
    const entityAged = validated(withOperation("getConversation", (operation) => Object.fromEntries(Object.entries(operation).filter(([name]) => name !== "cache"))));
    expect(rulesOf(entityAged)).toEqual([{ tool: "get_conversation", entity: "conversation", maxAgeMs: 300_000, key: "c-1" }]);
  });

  test("a read whose body slot carries the entity key gets the rule with that key, and a second read is answered from the mirror", async () => {
    const posted = validated(
      withOperation("getConversation", (operation) => ({ ...operation, method: "POST", path: "/api/conversations/lookup", request: { ...operation.request, body: { kind: "json", value: { id: "{id}" } } } })),
    );
    const tools = Result.getOrThrow(compileRecipe(posted, context));
    expect(rulesOf(posted)).toEqual([{ tool: "get_conversation", entity: "conversation", maxAgeMs: 60_000, key: "c-1" }]);
    const held = new Map<string, Held>();
    const store = MirrorAnswers.of({
      get: (account, entity, key) => Effect.sync(() => Option.flatMap(Option.fromUndefinedOr(held.get(`${account}/${entity}/${key}`)), answerOf)),
      update: (account, entity, key, next) => Effect.sync(() => void held.set(`${account}/${entity}/${key}`, next(Option.fromUndefinedOr(held.get(`${account}/${entity}/${key}`))))),
    });
    const sent: Array<string | undefined> = [];
    const reply = (request: SessionRequest) =>
      Effect.sync((): SessionReply => {
        sent.push(request.body);
        const { id } = JSON.parse(request.body ?? "{}");
        return { status: 200, headers: {}, body: JSON.stringify({ account: "a", conversation: { id, title: "Pat", messages: [] } }) };
      });
    const executor: Executor = { prepare: () => Effect.void, read: reply, write: reply };
    const observed = await inJournal((journal) =>
      Effect.gen(function* () {
        const dispatcher = yield* dispatcherOf(journal, executor, tools).pipe(Effect.provideService(MirrorAnswers, store));
        const read = () => Effect.map(dispatcher.dispatch({ tool: "get_conversation", input: { id: "c-1" } }), ({ value }) => value);
        return { first: yield* read(), second: yield* read(), sent, stored: [...held.keys()] };
      }),
    );
    const value = { id: "c-1", title: "Pat", messages: [] };
    expect(observed).toEqual({ first: value, second: value, sent: [JSON.stringify({ id: "c-1" })], stored: [`${session.account}/conversation/c-1`] });
  });

  test("a cached message read attributes a row to its reported author and name, an outgoing row without sender to the binding subject, and a row of unknown direction to its reported author or else to no one", () => {
    const cachedReceipt = validated(withOperation("readReceipt", (operation) => ({ ...operation, cache: { maxAge: 60 } })));
    const { bindings } = Result.getOrThrow(compileRecipe(cachedReceipt, context));
    const binding = bindings["read_receipt"];
    if (binding === undefined || !("mirror" in binding) || binding.mirror === undefined) throw new Error("the cached read_receipt compiles no mirror rule");
    const rule = binding.mirror;
    const rows = [
      { id: "m1", text: "Message 1", author: { id: "p-1", name: "Pat" }, direction: "in" },
      { id: "m2", text: "Message 2", direction: "out" },
      { id: "m3", text: "Message 3", author: { id: "p-1", name: null }, direction: "in" },
      { id: "m4", text: "Message 4", direction: null },
      { id: "m5", text: "Message 5", author: { id: "p-2", name: "Ada" }, direction: null },
    ];
    expect(rows.map((row) => ({ attribution: rule.attribution(row), text: rule.text(row) }))).toEqual([
      { attribution: { author: { id: "p-1", name: "Pat" } }, text: "Message 1" },
      { attribution: { author: { id: "a", name: null } }, text: "Message 2" },
      { attribution: { author: { id: "p-1", name: null } }, text: "Message 3" },
      { attribution: { author: null }, text: "Message 4" },
      { attribution: { author: { id: "p-2", name: "Ada" } }, text: "Message 5" },
    ]);
  });

  test("a read keys its entry with the fence string that a write to the same conversation withdraws", () => {
    const { bindings } = Result.getOrThrow(compileRecipe(recipe, context));
    const [read, write] = [bindings["get_conversation"], bindings["send_message"]];
    if (read === undefined || !("mirror" in read) || read.mirror === undefined || write === undefined || !("invalidates" in write)) throw new Error("the fixture recipe binds no cached read and no invalidating write");
    const rule = read.mirror;
    const withdrawn = (conversation: Json) => (write.invalidates ?? []).filter(({ entity }) => entity === rule.entity).map(({ entity, key }) => fenceOf(entity, key({ conversation, text: "hi" })));
    expect([fenceOf(rule.entity, rule.key({ id: "c-1" })), fenceOf(rule.entity, rule.key({ id: "7" }))]).toEqual([...withdrawn("c-1"), ...withdrawn("7")]);
  });
});

describe("the probe roles", () => {
  const probesOf = (document: CompiledRecipe, subject: string | undefined) => Result.getOrThrow(compileRecipe(document, { ...context, subject })).probes;
  const labelOf = (proof: Proof) => (proof._tag === "Anonymous" ? "anonymous" : (proof.subject ?? "nothing"));

  test("the compiled recipe holds one probe role per declared origin with the probe's request, bound or not", () => {
    const requests = (subject: string | undefined) => Object.fromEntries(Object.entries(probesOf(recipe, subject)).map(([origin, role]) => [origin, role.request()]));
    const probe = (operation: string, url: string): SessionRequest => ({ account: "a", operation, method: "GET", url, subject: { reply: ["account", "id"] } });
    const expected = { "http://127.0.0.1:8787": probe("session", "http://127.0.0.1:8787/session"), "http://127.0.0.1:8788": probe("transportSession", "http://127.0.0.1:8788/session") };
    expect({ bound: requests("a"), unbound: requests(undefined) }).toEqual({ bound: expected, unbound: expected });
  });

  test("a probe role classifies a recorded reply like the probe read and yields the subject it names", async () => {
    const decoded = (origin: string, status: number, body: Json | string, headers: Readonly<Record<string, string>> = {}) =>
      runAt(
        Effect.gen(function* () {
          const role = probesOf(checkpointed, undefined)[origin];
          if (role === undefined) return "no role";
          const reply = { status, headers, body: typeof body === "string" ? body : JSON.stringify(body) };
          const result = yield* Effect.result(role.decode(reply, undefined));
          if (Result.isSuccess(result)) return labelOf(result.success);
          return result.failure._tag === "Rejected" ? result.failure.error : result.failure._tag;
        }),
      );
    const rows = async (origin: string) => ({
      a: await decoded(origin, 200, { account: { id: "a", name: "Ada" } }),
      b: await decoded(origin, 200, { account: { id: "b", name: "Bea" } }),
      none: await decoded(origin, 200, { account: {} }),
      signedOut: await decoded(origin, 401, { error: "signed-out" }),
      redirected: await decoded(origin, 302, "", { location: "/login" }),
      missing: await decoded(origin, 404, { error: "not-found" }),
      text: await decoded(origin, 200, "<p>Verify it is you</p>"),
      selector: await decoded(origin, 200, { account: { id: "a" }, challenge: { kind: "pin" } }),
      throttled: await decoded(origin, 429, "", { "retry-after": "2" }),
    });
    const row = { a: "a", b: "b", none: "nothing", signedOut: "SignedOut", redirected: "Redirected", missing: "UpstreamChanged", text: "AccountCheckpoint", selector: "AccountCheckpoint", throttled: "Throttled" };
    expect({ origin: await rows("http://127.0.0.1:8787"), transport: await rows("http://127.0.0.1:8788") }).toEqual({ origin: row, transport: row });
  });

  test("the open recipe's probe proves the anonymous context by its 200 reply, and the site recipe's probe gives a subject proof with or without a subject, never the anonymous one", async () => {
    const decoded = (document: CompiledRecipe, body: Json) =>
      runAt(
        Effect.gen(function* () {
          const role = probesOf(document, undefined)["http://127.0.0.1:8787"];
          if (role === undefined) return "no role";
          const result = yield* Effect.result(role.decode({ status: 200, headers: {}, body: JSON.stringify(body) }, undefined));
          return Result.isSuccess(result) ? labelOf(result.success) : result.failure._tag;
        }),
      );
    expect({
      open: await decoded(openRecipe, { status: "open" }),
      withoutSubject: await decoded(recipe, { status: "open" }),
      withSubject: await decoded(recipe, { account: { id: "a", name: "Ada" } }),
    }).toEqual({ open: "anonymous", withoutSubject: "nothing", withSubject: "a" });
  });

  test("a probe read applies the text and selector markers before the status mapping, and a marker on another read is no checkpoint", async () => {
    const tools = Result.getOrThrow(compileRecipe(checkpointed, context));
    const signedIn = caseOf("whoami", "signed-in");
    const found = caseOf("get_conversation", "found");
    const observed = {
      text: await replayed(withReply(signedIn, 0, { status: 401, text: "Verify it is you" }), {}, tools),
      selector: await replayed(withReply(signedIn, 0, { status: 200, json: { account: { id: "a" }, challenge: {} } }), {}, tools),
      other: await replayed(withReply(found, 0, { status: 401, text: "Verify it is you" }), found.input, tools),
    };
    expect(observed).toEqual({
      text: { outcome: { error: "AccountCheckpoint" }, sent: 1, claims: ["settled rejected"] },
      selector: { outcome: { error: "AccountCheckpoint" }, sent: 1, claims: ["settled rejected"] },
      other: { outcome: { error: "SignedOut" }, sent: 1, claims: ["settled rejected"] },
    });
  });
});

describe("a probe redirect to a declared location", () => {
  const origin = "http://127.0.0.1:8787";
  const decoded = (document: CompiledRecipe, reply: Partial<SessionReply>) =>
    runAt(
      Effect.gen(function* () {
        const role = Result.getOrThrow(compileRecipe(document, context)).probes[origin];
        if (role === undefined) return "no role";
        const result = yield* Effect.result(role.decode({ status: 302, headers: {}, body: "", ...reply }, undefined));
        if (Result.isSuccess(result)) return result.success._tag === "Subject" ? (result.success.subject ?? "nothing") : "anonymous";
        return result.failure._tag === "Rejected" ? result.failure.error : result.failure._tag;
      }),
    );

  test("is AccountCheckpoint through the probe role, by observed target or Location header, and other targets stay Redirected", async () => {
    const observed = {
      relative: await decoded(located, { redirect: "/checkpoint/challenge/token-7" }),
      absolute: await decoded(located, { status: 303, redirect: `${origin}/checkpoint/lg/token-7` }),
      header: await decoded(located, { headers: { Location: "/checkpoint/challenge" } }),
      elsewhere: await decoded(located, { redirect: "/login" }),
      sibling: await decoded(located, { redirect: "/checkpoints" }),
      foreign: await decoded(located, { redirect: "http://127.0.0.1:8788/checkpoint/challenge" }),
      quoted: await decoded(located, { status: 200, body: JSON.stringify({ account: { id: "a" }, text: "Open /checkpoint/challenge to continue" }) }),
      unmarked: await decoded(recipe, { redirect: "/checkpoint/challenge" }),
    };
    const observes = (document: CompiledRecipe) => Object.values(Result.getOrThrow(compileRecipe(document, context)).probes).map((role) => role.observesRedirect);
    expect({ observed, observes: { located: observes(located), body: observes(checkpointed), none: observes(recipe) } }).toEqual({
      observed: {
        relative: "AccountCheckpoint",
        absolute: "AccountCheckpoint",
        header: "AccountCheckpoint",
        elsewhere: "Redirected",
        sibling: "Redirected",
        foreign: "Redirected",
        quoted: "a",
        unmarked: "Redirected",
      },
      observes: { located: [true, true], body: [false, false], none: [false, false] },
    });
  });

  test("carries a sign for a declared page and for a bare 401, and none for a bare 403, a 429 or a 999", async () => {
    const guarded = validated({ ...source, auth: { ...source.auth, checkpoint: [{ location: "/checkpoint/" }, { text: "Verify it is you" }, { selector: "#/challenge" }], signedOut: [{ location: "/login" }], errors: [{ status: 401, error: "SignedOut" }, { status: 403, error: "SignedOut" }, { status: 429, error: "Cooldown" }] } });
    const signOf = (reply: Partial<SessionReply>) =>
      runAt(
        Effect.gen(function* () {
          const role = Result.getOrThrow(compileRecipe(guarded, context)).probes[origin];
          if (role === undefined) return "no role";
          const result = yield* Effect.result(role.decode({ status: 302, headers: {}, body: "", ...reply }, undefined));
          if (Result.isSuccess(result)) return "no failure";
          return result.failure._tag === "Rejected" ? (result.failure.sign ?? "none") : result.failure._tag;
        }),
      );
    const body = "Verify it is you";
    expect({
      login: await signOf({ redirect: "/login" }),
      check: await signOf({ redirect: "/checkpoint/challenge" }),
      text: await signOf({ status: 200, body }),
      textBesidePerson: await signOf({ status: 200, body: JSON.stringify({ account: { id: "b" }, preview: body }) }),
      textBesideNobody: await signOf({ status: 200, body: JSON.stringify({ account: { id: "" }, preview: body }) }),
      textInRefusal: await signOf({ status: 403, body: JSON.stringify({ account: { id: "a" }, preview: body }) }),
      fieldBesidePerson: await signOf({ status: 200, body: JSON.stringify({ account: { id: "a" }, challenge: { kind: "pin" }, preview: body }) }),
      elsewhere: await signOf({ redirect: "/home" }),
      unauthorized: await signOf({ status: 401 }),
      forbidden: await signOf({ status: 403 }),
      throttled: await signOf({ status: 429, body }),
      denied: await signOf({ status: 999, body }),
    }).toEqual({ login: "signedOut", check: "checkpoint", text: "checkpoint", textBesidePerson: "signedIn", textBesideNobody: "checkpoint", textInRefusal: "checkpoint", fieldBesidePerson: "checkpoint", elsewhere: "Redirected", unauthorized: "unauthorized", forbidden: "none", throttled: "Throttled", denied: "none" });
  });

  test("is SignedOut through the probe role at a declared login path, and the role asks for the redirect target", async () => {
    const signedOut = validated({ ...source, auth: { ...source.auth, signedOut: [{ location: "/login" }] } });
    const observed = {
      login: await decoded(signedOut, { redirect: "/login?next=1" }),
      checkpoint: await decoded(signedOut, { redirect: "/checkpoint/challenge" }),
      foreign: await decoded(signedOut, { redirect: "http://127.0.0.1:8788/login" }),
      observes: Object.values(Result.getOrThrow(compileRecipe(signedOut, context)).probes).map((role) => role.observesRedirect),
    };
    expect(observed).toEqual({ login: "SignedOut", checkpoint: "Redirected", foreign: "Redirected", observes: [true, true] });
  });

  test("settles a recorded probe read as AccountCheckpoint through the core replay, and another read redirected there stays Redirected", async () => {
    const tools = Result.getOrThrow(compileRecipe(located, context));
    const page = caseOf("list_conversations", "first-page");
    const toCheckpoint = { status: 302, redirect: "/checkpoint/challenge/token-7" };
    const observed = {
      probe: await replayed(withReply(caseOf("whoami", "signed-in"), 0, toCheckpoint), {}, tools),
      read: await replayed(withReply(page, 0, toCheckpoint), page.input, tools),
    };
    expect(observed).toEqual({
      probe: { outcome: { error: "AccountCheckpoint" }, sent: 1, claims: ["settled rejected"] },
      read: { outcome: { error: "Redirected" }, sent: 1, claims: ["settled rejected"] },
    });
  });
});

describe("cursor continuations", () => {
  test("a continuation bound to another generation is CursorExpired, and a bare cursor is InputInvalid, both with no claim and no request", async () => {
    const stale = continuationAt(context.generation + 1);
    const second = caseOf("list_conversations", "second-page");
    const observed = [await replayed(second, { limit: 2, continuation: stale }), await replayed(second, { limit: 2, continuation: "listConversations:2" })];
    expect(observed).toEqual([
      { outcome: { error: "CursorExpired" }, sent: 0, claims: [] },
      { outcome: { error: "InputInvalid" }, sent: 0, claims: [] },
    ]);
  });
});

describe("lists with numbered pages", () => {
  const { listConversations } = source.operations;
  if (listConversations === undefined) throw new Error("The fixture site lists conversations.");
  const { evidence, ...listed } = listConversations;
  const byOffset = { kind: "offsetCount", offset: "start", count: "count", size: 4, advance: "rows" } as const;
  const byPage = (first: 0 | 1) => ({ kind: "pageNumber", page: "page", first }) as const;
  const numbered = (paging: NonNullable<typeof listed.paging>, request: NonNullable<typeof listed.request>, extra: Partial<typeof listConversations> = {}) =>
    validated({ ...source, operations: { ...source.operations, listConversations: { ...listed, input: { type: "object" }, paging, request, ...extra } } });
  const inAddress = { query: [{ name: "start", value: "{start}" }, { name: "count", value: "{count}" }] };
  const withPage = { query: [{ name: "page", value: "{page}" }] };
  const rows = (...ids: ReadonlyArray<string>) => ids.map((id) => ({ id, title: id }));
  const paged = (pages: ReadonlyArray<readonly [string, ReadonlyArray<string>, boolean?]>): ReplayCase => ({
    id: "numbered",
    tool: "list_conversations",
    input: {},
    binding: { account: "a", subject: "a" },
    expect: { result: {} },
    then: pages.slice(1).map(() => ({ follow: true as const, expect: { result: {} } })),
    exchanges: pages.map(([query, ids, end = false]) => ({ request: { method: "GET" as const, url: `http://127.0.0.1:8787/api/conversations?${query}` }, reply: { status: 200, json: { account: { id: "a" }, items: rows(...ids), end, epoch: 1 } } })),
  });
  const readBy = async (recipeOf: typeof recipe, replayCase: ReplayCase) => {
    const [format, core] = [await Effect.runPromise(runCase(recipeOf, replayCase)), await coreCalls(replayCase, recipeOf)];
    const shown = (calls: ReadonlyArray<CallVerdict>) => calls.map(({ outcome }) => (outcome._tag === "error" ? outcome.error : { ids: ((outcome.value as { readonly items: ReadonlyArray<{ readonly id: string }> }).items).map(({ id }) => id), more: isRecord(outcome.value) && "continuation" in outcome.value }));
    expect({ calls: shown(core.calls), strays: core.strays, sent: core.exchanges }).toEqual({ calls: shown(format.calls), strays: [], sent: format.attempts });
    return shown(format.calls);
  };
  const three = [{ ids: ["c-1", "c-2"], more: true }, { ids: ["c-3", "c-4"], more: true }, { ids: [], more: false }];

  test("a website that sends half of the size asked for gives every row, and the empty page ends the list", async () => {
    expect(await readBy(numbered(byOffset, inAddress), paged([["start=0&count=4", ["c-1", "c-2"]], ["start=2&count=4", ["c-3", "c-4"]], ["start=4&count=4", []]]))).toEqual(three);
  });

  test("a website that counts hidden rows is asked for the next page by the size, and the empty page ends the list", async () => {
    expect(await readBy(numbered({ ...byOffset, advance: "size" }, inAddress), paged([["start=0&count=4", ["c-1", "c-2"]], ["start=4&count=4", ["c-3", "c-4"]], ["start=8&count=4", []]]))).toEqual(three);
  });

  test.each([0, 1] as const)("the page after number %i is the next one, and the empty page ends the list", async (first) => {
    expect(await readBy(numbered(byPage(first), withPage), paged([[`page=${first}`, ["c-1", "c-2"]], [`page=${first + 1}`, ["c-3", "c-4"]], [`page=${first + 2}`, []]]))).toEqual(three);
  });

  test.each([
    ["offsets", byOffset, inAddress, ["start=0&count=4", "start=1&count=4"]],
    ["page numbers", byPage(1), withPage, ["page=1", "page=2"]],
  ] as const)("the end that the website names closes a list by %s without an empty page", async (_, paging, request, [one, two]) => {
    const ending = numbered(paging, request, evidence === undefined ? {} : { evidence });
    expect(await readBy(ending, paged([[one, ["c-1"]], [two, ["c-2"], true]]))).toEqual([{ ids: ["c-1"], more: true }, { ids: ["c-2"], more: false }]);
  });

  test.each([
    ["offsets", { ...byOffset, omitFirst: true }, inAddress, ["count=4", "start=2&count=4", "start=4&count=4"]],
    ["page numbers from 1", { ...byPage(1), omitFirst: true }, withPage, ["", "page=2", "page=3"]],
    ["page numbers from 0", { ...byPage(0), omitFirst: true }, withPage, ["", "page=1", "page=2"]],
  ] as const)("the first request of a list by %s has no number when the recipe leaves it out, and the next ones have it", async (_, paging, request, [one, two, last]) => {
    const pages = paged([[one, ["c-1", "c-2"]], [two, ["c-3", "c-4"]], [last, []]]);
    const exchanges = pages.exchanges.map((exchange) => ("request" in exchange ? { ...exchange, request: { ...exchange.request, url: exchange.request.url.replace(/\?$/u, "") } } : exchange));
    expect(await readBy(numbered(paging, request), { ...pages, exchanges })).toEqual(three);
  });

  test("a body takes the number of the page as a number", async () => {
    const reading = numbered(byOffset, { body: { kind: "json", value: { from: "{start}", size: "{count}" } } }, { method: "POST" });
    const [page] = paged([["", ["c-1"]]]).exchanges;
    if (page === undefined || !("request" in page)) throw new Error("The case holds a request.");
    const exchanges = [{ ...page, request: { method: "POST" as const, url: "http://127.0.0.1:8787/api/conversations", body: { kind: "json" as const, value: { from: 0, size: 4 } } } }];
    expect(await readBy(reading, { ...paged([]), exchanges })).toEqual([{ ids: ["c-1"], more: true }]);
  });

  test.each(["-1", "1.5", "two", "9999999999999999"])("a continuation with the number %s is InputInvalid before any request", async (cursor) => {
    const tools = Result.getOrThrow(compileRecipe(numbered(byPage(1), withPage), context));
    const continuation = Result.getOrThrow(pageCodec.issue("listConversations", cursorPaging, context, {}, { next: cursor, request: { url: "http://127.0.0.1:8787/api/conversations" } }));
    expect(await replayed(paged([["page=1", []]]), { continuation: continuation ?? "" }, tools)).toEqual({ outcome: { error: "InputInvalid" }, sent: 0, claims: [] });
  });
});

describe("role values that leave the declared route", () => {
  test("a lookup or list value that would move the request off its route is OriginDenied with no handoff of the next role", async () => {
    const pat = caseOf("read_conversation", "pat");
    const details = caseOf("list_conversation_details", "two-details");
    const hostile = (id: string, replayCase: ReplayCase): ReplayCase => ({
      ...replayCase,
      exchanges: replayCase.exchanges.slice(0, 1).map((exchange) => ({
        ...exchange,
        reply: replayCase === pat ? { status: 200, json: { account: "a", match: { id } } } : { status: 200, json: { account: { id: "a" }, items: [{ id: "c-1", title: "Pat and Ada" }, { id, title: "Away" }], end: true, epoch: 1 } },
      })),
    });
    const observed = await Promise.all(["..", "."].flatMap((id) => [replayed(hostile(id, pat)), replayed(hostile(id, details))]));
    const denied = { outcome: { error: "OriginDenied" }, sent: 1, claims: ["settled rejected"] };
    expect(observed).toEqual([denied, denied, denied, denied]);
  });
});

describe("the compiled admission vector", () => {
  test("a call reserves the summary's class sums, route units and day units before its first request", async () => {
    const reserved = (replayCase: ReplayCase) =>
      inJournal((journal) =>
        Effect.gen(function* () {
          const origin = recorded(replayCase);
          const reached = yield* Deferred.make<void>();
          const opened = yield* Deferred.make<void>();
          const paused: Executor = { ...origin.executor, read: (request) => Effect.andThen(Effect.andThen(Deferred.succeed(reached, undefined), Deferred.await(opened)), origin.executor.read(request)) };
          const dispatcher = yield* dispatcherOf(journal, paused);
          const running = yield* Effect.forkChild(dispatcher.dispatch({ tool: replayCase.tool, input: replayCase.input }));
          yield* Deferred.await(reached);
          const summary = Result.getOrThrow(summarizeTool(recipe, replayCase.tool));
          const budget = (name: string) => budgetOf({ classWindow: periodWindow(recipe.document.limits.classes[name]?.window ?? "utcDay"), routeLimit: 30 });
          const routes = Object.keys(summary.cost.routes);
          const classes = Object.keys(summary.cost.classes);
          const balances = yield* Effect.forEach(classes, (name) => Effect.orDie(journal.balances(session.account, budget(name), { class: name, route: routes[0] ?? "" })));
          const routed = yield* Effect.forEach(routes, (route) => Effect.orDie(journal.balances(session.account, budget(classes[0] ?? ""), { class: classes[0] ?? "", route })));
          const spent = {
            classes: Object.fromEntries(classes.map((name, index) => [name, balances[index]?.class.spent])),
            routes: Object.fromEntries(routes.map((route, index) => [route, routed[index]?.route.spent])),
            day: balances[0]?.day.spent,
          };
          yield* Deferred.succeed(opened, undefined);
          yield* Effect.ignore(Fiber.join(running));
          return { spent, cost: summary.cost };
        }),
      );
    const observed = [await reserved(caseOf("send_message", "committed")), await reserved(caseOf("list_conversation_details", "two-details"))];
    expect(observed.map(({ spent }) => spent)).toEqual(observed.map(({ cost }) => cost));
    expect(observed.map(({ cost }) => cost)).toEqual([
      { classes: { read: 2, message: 2 }, routes: { api: 2, send: 2 }, day: 4 },
      { classes: { read: 3 }, routes: { api: 3 }, day: 3 },
    ]);
  });

  test("a write with one free send slot or three free day units sends nothing, and with two slots and four day units it sends its three requests", async () => {
    const limited = async (perMinute: number, accountPerDay: number) => {
      const tools = Result.getOrThrow(compileRecipe(validated({ ...source, limits: { ...source.limits, routes: { ...source.limits.routes, send: { perMinute } }, accountPerDay } }), context));
      return replayed(caseOf("send_message", "committed"), undefined, tools);
    };
    const refused = { outcome: { error: "RateLimited" }, sent: 0, claims: [] };
    expect([await limited(1, 3), await limited(1, 4), await limited(2, 3), await limited(2, 4)]).toEqual([refused, refused, refused, { outcome: { result: { id: "c-1-m4" } }, sent: 3, claims: ["settled committed"] }]);
  });
});

describe("the open fixture recipe without a context subject", () => {
  test("each recorded open case gives its expectation through the compiled bindings, and list_stations is no signed-out read", async () => {
    const tools = Result.getOrThrow(compileRecipe(openRecipe, { ...context, subject: undefined }));
    const observed = [];
    for (const replayCase of openCases) observed.push(await replayed(replayCase, replayCase.input, tools));
    expect({ observed, signedOut: tools.bindings["list_stations"]?.signedOut }).toEqual({
      observed: openCases.map((replayCase) => ({ outcome: replayCase.expect, sent: 1, claims: [`settled ${"error" in replayCase.expect ? "rejected" : "committed"}`] })),
      signedOut: false,
    });
  });
});

describe("the read order without a context subject", () => {
  test("an unbound read is SignedOut with no claim and no request, after an invalid input is refused as InputInvalid", async () => {
    const unbound = Result.getOrThrow(compileRecipe(recipe, { ...context, subject: undefined }));
    const found = caseOf("get_conversation", "found");
    const thread = caseOf("list_messages", "thread-complete");
    const observed = {
      valid: await replayed(found, found.input, unbound),
      invalid: await replayed(found, { id: 7 }, unbound),
      emptyId: await replayed(found, { id: "" }, unbound),
      emptyThread: await replayed(thread, { conversation: "" }, unbound),
    };
    const invalid = { outcome: { error: "InputInvalid" }, sent: 0, claims: [] };
    expect(observed).toEqual({ valid: { outcome: { error: "SignedOut" }, sent: 0, claims: [] }, invalid, emptyId: invalid, emptyThread: invalid });
  });

  test("a read whose request names the context subject is SignedOut, not InputInvalid, without that subject", async () => {
    const bound = validated({ ...withOperation("listConversations", accountSent), operations: { ...withOperation("listConversations", accountSent).operations, getConversation: accountSent(source.operations["getConversation"] ?? {}) } });
    const unbound = Result.getOrThrow(compileRecipe(bound, { ...context, subject: undefined }));
    const first = caseOf("list_conversations", "first-page");
    const found = caseOf("get_conversation", "found");
    const observed = {
      list: await replayed(first, first.input, unbound),
      listInvalid: await replayed(first, { limit: 0 }, unbound),
      single: await replayed(found, found.input, unbound),
      singleInvalid: await replayed(found, { id: 7 }, unbound),
    };
    const signedOut = { outcome: { error: "SignedOut" }, sent: 0, claims: [] };
    const invalid = { outcome: { error: "InputInvalid" }, sent: 0, claims: [] };
    expect(observed).toEqual({ list: signedOut, listInvalid: invalid, single: signedOut, singleInvalid: invalid });
  });

  test("a read that names the account in neither its request nor its reply is SignedOut without that subject", async () => {
    const unnamed = validated(withOperation("getConversation", (operation) => Object.fromEntries(Object.entries(operation).filter(([name]) => name !== "subject"))));
    const found = caseOf("get_conversation", "found");
    const answered = async (subject: string | undefined) => (await replayed(found, found.input, Result.getOrThrow(compileRecipe(unnamed, { ...context, subject })))).outcome;
    expect({ signedOut: await answered(undefined), signedIn: await answered("a") }).toEqual({ signedOut: { error: "SignedOut" }, signedIn: found.expect });
  });
});

describe("write identity and settlement", () => {
  const twice = (second: { readonly tool: string; readonly input: Json }, first: Json = { conversation: "c-1", text: "hello" }) =>
    inJournal((journal) =>
      Effect.gen(function* () {
        const origin = recorded(caseOf("send_message", "committed"));
        const dispatcher = yield* dispatcherOf(journal, origin.executor);
        const sent = classOf(yield* Effect.result(Effect.map(dispatcher.dispatch({ tool: "send_message", input: first }), ({ value }) => value)));
        const again = classOf(yield* Effect.result(Effect.map(dispatcher.dispatch(second), ({ value }) => value)));
        const [claim] = yield* journal.claims;
        const attempt = claim === undefined ? undefined : yield* Effect.orDie(journal.attemptOf(claim.id));
        return { sent, again: "result" in again && isRecord(again.result) ? Object.keys(again.result) : again, requests: origin.sent().length, attempt };
      }),
    );

  test("a call through an alias has the identity of the same call under the canonical names, so it is a duplicate with no second request", async () => {
    const observed = [
      await twice({ tool: "post_message", input: { thread: "c-1", body: "hello" } }),
      await twice({ tool: "post_message", input: { thread: "c-1", body: "hello", intentId: "i-1" } }, { conversation: "c-1", text: "hello", intentId: "i-1" }),
    ];
    const duplicate = { sent: { result: { id: "c-1-m4" } }, again: ["duplicateOf", "outcome"], requests: 3 };
    expect(observed.map(({ attempt: _, ...rest }) => rest)).toEqual([duplicate, duplicate]);
  });

  test("an intent reused with a changed extra field is InputInvalid, and with the same extra field a duplicate", async () => {
    const first = { conversation: "c-1", text: "hello", extra: 1, intentId: "i-1" };
    const observed = [await twice({ tool: "send_message", input: { ...first, extra: 2 } }, first), await twice({ tool: "send_message", input: first }, first)];
    expect(observed.map(({ again, requests }) => ({ again, requests }))).toEqual([
      { again: { error: "InputInvalid" }, requests: 3 },
      { again: ["duplicateOf", "outcome"], requests: 3 },
    ]);
  });

  test("a committed write stores its projected value in the attempt record", async () => {
    const { attempt } = await twice({ tool: "send_message", input: { conversation: "c-1", text: "hello" } });
    expect(attempt).toEqual(Option.some(expect.objectContaining({ state: "committed", value: { id: "c-1-m4" } })));
  });
});

describe("a 429 write under a recipe that maps no 429", () => {
  test("keeps the cooldown: a token echo is a rejected Cooldown, and a bare reply stays unknown with a stored deadline", async () => {
    const tools = Result.getOrThrow(compileRecipe(unmapped, context));
    const run = (id: string) =>
      inJournal((journal) =>
        Effect.gen(function* () {
          const replayCase = caseOf("send_message", id);
          const dispatcher = yield* dispatcherOf(journal, recorded(replayCase).executor, tools);
          const first = classOf(yield* Effect.result(Effect.map(dispatcher.dispatch({ tool: "send_message", input: replayCase.input }), ({ value }) => value)));
          const later = classOf(yield* Effect.result(Effect.map(dispatcher.dispatch({ tool: "send_message", input: { conversation: "c-1", text: "later" } }), ({ value }) => value)));
          return { first, claims: (yield* journal.claims).map(({ outcome }) => outcome), later };
        }),
      );
    expect([await run("rate-limited"), await run("rate-limited-bare")]).toEqual([
      { first: { error: "Cooldown" }, claims: ["rejected"], later: { error: "Cooldown" } },
      { first: { error: "OutcomeUnknown" }, claims: ["maybe_committed"], later: { error: "Cooldown" } },
    ]);
  });
});

describe("an account that the site answered with 999 or 429", () => {
  const found = caseOf("get_conversation", "found");
  const committed = caseOf("send_message", "committed");
  const refused = { applied: false, token: "t-1" };

  const thenServed = (replayCase: ReplayCase, index: number, reply: Exchange["reply"]): ReplayCase => ({
    ...replayCase,
    exchanges: [...withReply(replayCase, index, reply).exchanges.slice(0, index + 1), ...replayCase.exchanges],
  });

  const heldUntil = (until: number, replayCase: ReplayCase, document: CompiledRecipe = recipe, controls: ReadonlyArray<Schema.JsonObject> = [{}]) =>
    scratch((file) =>
      runAt(
        Effect.gen(function* () {
          const origin = recorded(replayCase);
          const tools = Result.getOrThrow(compileRecipe(document, context));
          const answers = (generation: "fresh" | "retained", given: ReadonlyArray<Schema.JsonObject>) =>
            withJournal(
              file,
              (journal) =>
                Effect.gen(function* () {
                  const before = origin.sent().length;
                  const dispatcher = yield* dispatcherOf(journal, origin.executor, tools);
                  const told = yield* Effect.forEach(given, (control) =>
                    Effect.map(Effect.result(dispatcher.dispatch({ tool: replayCase.tool, input: { ...(isRecord(replayCase.input) ? replayCase.input : {}), ...control } })), (result) => {
                      if (Result.isSuccess(result)) return "served";
                      const { _meta, content } = toToolResult(result.failure);
                      const { class: error, nextAction } = _meta[errorMeta];
                      const at = nextAction.kind === "wait_until" ? nextAction.until : nextAction.kind === "ask_before_new_attempt" ? nextAction.after : undefined;
                      const text = JSON.stringify(content);
                      const [source = "without a source"] = nextAction.kind === "wait_until" ? (/The (?:provider reported|engine computed) this time\./u.exec(text) ?? []) : [""];
                      return at === undefined ? error : [error, nextAction.kind, at, text.includes(at) ? source : "not in the text"].join(" ").trimEnd();
                    }),
                  );
                  return { told, sent: origin.sent().length - before };
                }),
              { generation },
            );
          const first = yield* answers("fresh", controls.slice(0, 1));
          const restarted = yield* answers("retained", controls);
          yield* elapse(until - start - 1);
          const last = yield* answers("retained", controls);
          yield* elapse(1);
          return { first, restarted, last, after: yield* answers("retained", controls.slice(0, 1)), strays: origin.strays() };
        }),
      ),
    );

  const hour = start + 3_600_000;

  const nextDay = start + 86_400_000;

  const [computed, reported] = ["The engine computed this time.", "The provider reported this time."];

  test.each([
    [999, "no Retry-After", {}, hour, computed],
    [999, "a Retry-After that cannot be read", { "retry-after": "soon" }, hour, computed],
    [999, "a Retry-After of 120 s", { "retry-after": "120" }, start + 120_000, reported],
    [429, "no Retry-After", {}, start + 60_000, computed],
    [429, "a Retry-After that cannot be read", { "retry-after": "soon" }, start + 60_000, computed],
    [429, "a Retry-After of 120 s", { "retry-after": "120" }, start + 120_000, reported],
    [429, "a Retry-After of 23 hours", { "retry-after": "82800" }, start + 82_800_000, reported],
    [429, "a time stamp as its Retry-After", { "retry-after": "1798000000" }, nextDay, reported],
    [429, "a Retry-After too long for a date", { "retry-after": "8999999999999" }, nextDay, reported],
    [429, "a Retry-After date in ten years", { "retry-after": "Wed, 10 Dec 2036 09:00:00 GMT" }, nextDay, reported],
    [999, "a time stamp as its Retry-After", { "retry-after": "1798000000" }, nextDay, reported],
  ])("is held after a %i with %s, by a read and by each read before a write, across a restart, with the source of the time, and the same call sends once when the hold ends", async (status, _, headers, until, source) => {
    const observed = {
      read: await heldUntil(until, thenServed(found, 0, { status, headers })),
      live: await heldUntil(until, thenServed(committed, 0, { status, headers }), recipe, [{ intentId: "i-1" }]),
      token: await heldUntil(until, thenServed(committed, 1, { status, headers }), recipe, [{ intentId: "i-1" }]),
    };
    const waiting = { told: [`Cooldown wait_until ${new Date(until).toISOString()} ${source}`], sent: 0 };
    const expected = (denied: number, served: number) => ({ first: { told: status === 999 ? ["RequestDenied"] : waiting.told, sent: denied }, restarted: waiting, last: waiting, after: { told: ["served"], sent: served }, strays: [] });
    expect(observed).toEqual({ read: expected(1, 1), live: expected(1, 3), token: expected(2, 3) });
  });

  test("is held after the reply to a write, which is never sent again, and an equal write gets the advice that it gets after a 429", async () => {
    const intents = [{ intentId: "i-1" }, { intentId: "i-2" }];
    const run = async (status: number, headers: Readonly<Record<string, string>>) => ({
      undeclared: await heldUntil(hour, thenServed(committed, 2, { status, headers }), recipe, intents),
      zeroEffect: await heldUntil(hour, thenServed(committed, 2, { status, headers, json: refused }), withErrors([]), intents),
    });
    const [denied, limited] = [await run(999, {}), await run(429, { "retry-after": "3600" })];
    const advice = `Cooldown ask_before_new_attempt ${new Date(hour).toISOString()}`;
    const expected = (first: string, again: string) => {
      const held = { told: [again, advice], sent: 0 };
      return { first: { told: [first], sent: 3 }, restarted: held, last: held, after: { told: [again], sent: 0 }, strays: [] };
    };
    expect({ denied, limited }).toEqual({
      denied: { undeclared: expected("OutcomeUnknown", "OutcomeUnknown"), zeroEffect: expected("RequestDenied", "AttemptRejected") },
      limited: { undeclared: expected("OutcomeUnknown", "OutcomeUnknown"), zeroEffect: expected(advice, "AttemptRejected") },
    });
  });

  const stopped = (status: number, replayCase: ReplayCase, after: string, sentBefore: number) =>
    inJournal((journal) =>
      Effect.gen(function* () {
        const origin = recorded({ ...replayCase, exchanges: [...replayCase.exchanges.slice(0, sentBefore), ...replayCase.exchanges] });
        const [reached, opened] = [yield* Deferred.make<void>(), yield* Deferred.make<void>()];
        const read: Executor["read"] = (request) => {
          if (request.operation === "getConversation") return Effect.succeed({ status, headers: {}, body: "" });
          const reply = origin.executor.read(request);
          return request.operation === after ? Effect.tap(reply, () => Effect.andThen(Deferred.succeed(reached, undefined), Deferred.await(opened))) : reply;
        };
        const dispatcher = yield* dispatcherOf(journal, { ...origin.executor, read });
        const called = (tool: string, input: Json) =>
          Effect.map(Effect.result(Effect.map(dispatcher.dispatch({ tool, input }), ({ value }) => value)), (result) => {
            if (Result.isSuccess(result)) return isRecord(result.success) && "duplicateOf" in result.success ? "duplicate" : "served";
            const { class: error, nextAction } = toToolResult(result.failure)._meta[errorMeta];
            return nextAction.kind === "wait_until" ? `${error} until ${nextAction.until}` : error;
          });
        const input = { ...(isRecord(replayCase.input) ? replayCase.input : {}), ...(after === "composeToken" ? { intentId: "i-1" } : {}) };
        const running = yield* Effect.forkChild(called(replayCase.tool, input));
        yield* Deferred.await(reached);
        const other = yield* called("get_conversation", found.input ?? {});
        yield* Deferred.succeed(opened, undefined);
        const answer = yield* Fiber.join(running);
        const [sent, claims, history] = [origin.sent().length, yield* journal.claims, yield* journal.extract(session.account)];
        yield* elapse(status === 999 ? 3_600_000 : 60_000);
        const again = [yield* called(replayCase.tool, input), ...(after === "composeToken" ? [yield* called(replayCase.tool, input)] : [])];
        return { other, answer, sent, claim: claims.find(({ operation }) => operation !== "getConversation")?.outcome, counted: history.map(({ requests }) => requests).toSorted(), again, sentAgain: origin.sent().length - sent, strays: origin.strays() };
      }),
    );

  test.each([
    [999, "RequestDenied", hour],
    [429, `Cooldown until ${new Date(start + 60_000).toISOString()}`, start + 60_000],
  ])("sends nothing more after a %i to another call, neither the next request of a running read nor a running write after its token, counts only what was sent, and sends the same call once after the hold", async (status, other, until) => {
    const details = caseOf("list_conversation_details", "two-details");
    const answer = `Cooldown until ${new Date(until).toISOString()}`;
    expect({ read: await stopped(status, details, "listConversations", 1), write: await stopped(status, committed, "composeToken", 2) }).toEqual({
      read: { other, answer, sent: 1, claim: "rejected", counted: [1, 1], again: ["served"], sentAgain: details.exchanges.length, strays: [] },
      write: { other, answer, sent: 2, claim: "not_sent", counted: [1, 2], again: ["served", "duplicate"], sentAgain: 3, strays: [] },
    });
  });

  test.each([
    ["in its preparation", "preparation", { state: "not_sent", retry: "as_is" }],
    ["between its marker and its send", "marker", { state: "rejected", retry: "as_is" }],
    ["in Chrome right before its request", "chrome", { state: "rejected", retry: "as_is" }],
  ] as const)("a write that a hold reaches %s is not sent and only told to wait, and the same call sends once after the hold", async (_, place, attempt) => {
    const observed = await inJournal((journal) =>
      Effect.gen(function* () {
        const origin = recorded({ ...committed, exchanges: [...committed.exchanges.slice(0, 2), ...committed.exchanges] });
        const holding = Effect.orDie(journal.coolDown(session.account, "http://127.0.0.1:8787", { until: hour, untilOrigin: "provider" }));
        let armed = true;
        const holdsAt = (at: typeof place) =>
          Effect.suspend(() => {
            if (!armed || at !== place) return Effect.void;
            armed = false;
            return holding;
          });
        const executor: Executor = {
          ...origin.executor,
          prepare: () => holdsAt("preparation"),
          write: (request) => Effect.andThen(holdsAt("chrome"), Effect.andThen(request.unpaused ?? Effect.void, origin.executor.write(request))),
        };
        const store: Journal = { ...journal, handoff: (claim, send, ...rest) => journal.handoff(claim, Effect.andThen(holdsAt("marker"), send), ...rest) };
        const dispatcher = yield* dispatcherOf(store, executor);
        const call = Effect.map(Effect.result(Effect.map(dispatcher.dispatch({ tool: "send_message", input: { conversation: "c-1", text: "hello", intentId: "i-1" } }), ({ value }) => value)), (result) =>
          Result.isSuccess(result) ? (isRecord(result.success) && "duplicateOf" in result.success ? "duplicate" : "served") : toToolResult(result.failure)._meta[errorMeta].nextAction.kind,
        );
        const first = yield* call;
        const [claim] = yield* journal.claims;
        const stored = Option.getOrUndefined(yield* journal.attemptOf(claim?.id ?? ""));
        const spent = (yield* journal.balances(session.account, budgetOf({ classWindow: periodWindow("utcWeek") }), { class: "message", route: "send" })).class.spent;
        const [early, sent] = [yield* call, origin.sent().length];
        yield* elapse(3_600_000);
        return { first, stored, ...(place === "chrome" ? {} : { spent }), early, sent, second: yield* call, third: yield* call, sentAgain: origin.sent().length - sent, strays: origin.strays() };
      }),
    );
    expect(observed).toEqual({ first: "wait_until", stored: attempt, ...(place === "chrome" ? {} : { spent: 0 }), early: "wait_until", sent: 2, second: "served", third: "duplicate", sentAgain: 3, strays: [] });
  });

  test("differs from one that got a 403 mapped to RequestDenied or a checkpoint page, where the next call reaches the site at once", async () => {
    const denying = withErrors([{ status: 403, error: "RequestDenied" }], [409, 429, 403]);
    const nextAt = async (replayCase: ReplayCase, document: CompiledRecipe, next: ReplayCase = replayCase) =>
      inJournal((journal) =>
        Effect.gen(function* () {
          const origin = recorded(replayCase);
          const dispatcher = yield* dispatcherOf(journal, origin.executor, Result.getOrThrow(compileRecipe(document, context)));
          const called = ({ tool, input = {} }: ReplayCase) => Effect.map(Effect.result(Effect.map(dispatcher.dispatch({ tool, input }), ({ value }) => value)), (result) => (Result.isSuccess(result) ? "served" : result.failure._tag));
          return [yield* called(replayCase), yield* called(next), origin.sent().length];
        }),
      );
    const observed = {
      read: await nextAt(thenServed(found, 0, { status: 403 }), denying),
      write: await nextAt({ ...committed, exchanges: [...withReply(committed, 2, { status: 403, json: refused }).exchanges, ...found.exchanges] }, denying, found),
      checkpoint: await nextAt(thenServed(caseOf("whoami", "signed-in"), 0, { status: 200, text: "Verify it is you" }), checkpointed),
    };
    expect(observed).toEqual({ read: ["RequestDenied", "served", 2], write: ["RequestDenied", "served", 4], checkpoint: ["AccountCheckpoint", "served", 2] });
  });
});

describe("writes through two aliases of one operation", () => {
  const metaOf = (result: Result.Result<Json, Parameters<typeof toToolResult>[0]>) => (Result.isSuccess(result) ? result.success : toToolResult(result.failure)._meta[errorMeta]);

  test("a changed intent through the alias names the conflict, and a changed repeat through the alias is InputInvalid without a reason", async () => {
    const observed = await inJournal((journal) =>
      Effect.gen(function* () {
        const origin = recorded(caseOf("send_message", "committed"));
        const dispatcher = yield* dispatcherOf(journal, origin.executor);
        yield* dispatcher.dispatch({ tool: "send_message", input: { conversation: "c-1", text: "hello", intentId: "i-1" } });
        const [claim] = yield* journal.claims;
        const intent = metaOf(yield* Effect.result(Effect.map(dispatcher.dispatch({ tool: "post_message", input: { thread: "c-1", body: "changed", intentId: "i-1" } }), ({ value }) => value)));
        const repeat = metaOf(yield* Effect.result(Effect.map(dispatcher.dispatch({ tool: "post_message", input: { thread: "c-1", body: "changed", repeatOf: claim?.id ?? "" } }), ({ value }) => value)));
        return { intent, repeat, requests: origin.sent().length };
      }),
    );
    const invalid = { class: "InputInvalid", code: "input_invalid", nextAction: { kind: "correct_input" } };
    expect(observed).toEqual({ intent: { ...invalid, details: { paths: [], reason: "intentConflict" } }, repeat: { ...invalid, details: { paths: [] } }, requests: 3 });
  });

  const resumedThroughAlias = (failing: boolean) =>
    inJournal((journal) =>
      Effect.gen(function* () {
        const origin = recorded(caseOf("send_message", "committed"));
        const resources = [{ kind: "account", account: session.account, integration: "site" }] as const;
        const tools = ["send_message", "post_message"].map((name) => ({ name, integration: "site", effect: "write" }) as const);
        const authorities = { grant: { principal: { entry: "stdio", profile: session.scope }, selection: { kind: "allAccounts", defaultLevel: "readWrite" }, newTools: "level", known: [], entries: [] }, accounts: resources, tools } as const;
        const under = (store: Journal, lease: ExecutorLease["Service"]) =>
          makeDispatcher<never>(store, settingsOf(compiled.limits, always), compiled.bindings, { ...session, authorities: fencedBy(Effect.succeed({ ...authorities, principal })) }).pipe(
            Effect.provideService(ExecutorLease, lease),
            Effect.provide(Layer.mergeAll(Digest.layerWebCrypto, layerZones)),
          );
        const stopped = yield* under({ ...journal, admit: (...args) => Effect.andThen(journal.admit(...args), Effect.die("stopped after admission")) }, fixedLease(origin.executor));
        yield* Effect.exit(stopped.dispatch({ tool: "send_message", input: { conversation: "c-1", text: "hello", intentId: "i-1" } }));
        const [claim] = yield* journal.claims;
        const id = claim?.id ?? "";
        yield* journal.recover;
        const lease: ExecutorLease["Service"] = failing ? { acquire: () => Effect.fail(new SessionUnavailable({ account: session.account })) } : fixedLease(origin.executor);
        const resumed = classOf(yield* Effect.result(Effect.map((yield* under(journal, lease)).dispatch({ tool: "post_message", input: { thread: "c-1", body: "hello", intentId: "i-1" } }), ({ value }) => value)));
        const stored = Option.map(yield* journal.attemptInScope(session.scope, id), ({ tool, attempt }) => [tool, attempt.state]);
        const elsewhere = Option.isSome(yield* journal.attemptInScope("other", id));
        return { resumed, stored, elsewhere, sent: origin.sent().length };
      }),
    );

  test("a claim admitted through one alias and dispatched through the other records the dispatching tool, which its scope alone resolves", async () => {
    expect(await resumedThroughAlias(false)).toEqual({ resumed: { result: { id: "c-1-m4" } }, stored: Option.some(["post_message", "committed"]), elsewhere: false, sent: 3 });
  });

  test("a retry through the other alias that never reaches the dispatch marker keeps the admitting tool", async () => {
    expect(await resumedThroughAlias(true)).toEqual({ resumed: { error: "SessionUnavailable" }, stored: Option.some(["send_message", "not_sent"]), elsewhere: false, sent: 0 });
  });
});

describe("paged evidence through the compiled bindings", () => {
  test.each(named)("the recorded case %s certifies the coverage of the shared sequence rule and of cases.json", async (_, replayCase) => {
    const format = await Effect.runPromise(runCase(recipe, replayCase));
    const { coverage } = await coreRunOf(replayCase);
    expect({ shared: coverage, recorded: coverage }).toEqual({ shared: format.coverage, recorded: replayCase.coverage ?? [] });
  });

  test("only full-sequence, sixteen and thread-complete close a certified pass", async () => {
    const certified = await Promise.all(named.map(async ([name, replayCase]) => ({ name, ranges: (await coreRunOf(replayCase)).coverage.length })));
    expect(certified.filter(({ ranges }) => ranges > 0)).toEqual([
      { name: "list_conversations/full-sequence", ranges: 1 },
      { name: "list_conversations/sixteen", ranges: 1 },
      { name: "list_messages/thread-complete", ranges: 1 },
    ]);
  });

  test("a closed pass whose last page repeats an identity certifies nothing, and a fresh last page certifies the pass", async () => {
    const twoPages = (last: { readonly id: string; readonly title: string }): ReplayCase => {
      const full = caseOf("list_conversations", "full-sequence");
      const [first, second] = full.exchanges;
      if (first === undefined || second === undefined) throw new Error("full-sequence holds three exchanges.");
      const page = { account: { id: "a" }, items: [last], next: null, end: true, epoch: 1 };
      return { ...full, id: "repeated", then: [{ follow: true, expect: { result: { items: [last] } } }], exchanges: [first, { ...second, reply: { status: 200, json: page } }] };
    };
    const coverageOf = async (replayCase: ReplayCase) => ({ format: (await Effect.runPromise(runCase(recipe, replayCase))).coverage, core: (await coreCalls(replayCase)).coverage });
    const repeated = await coverageOf(twoPages({ id: "c-2", title: "Lee and Ada" }));
    const fresh = await coverageOf(twoPages({ id: "c-3", title: "Kim and Ada" }));
    const certified: Coverage = { operation: "listConversations", scope: "account", filter: {}, order: "listed", account: "a", generation: 0, identities: ["c-1", "c-2", "c-3"] };
    expect({ repeated, fresh }).toEqual({ repeated: { format: [], core: [] }, fresh: { format: [certified], core: [certified] } });
  });

  test("a page whose next cursor does not decode answers UpstreamChanged and fills nothing", async () => {
    const full = caseOf("list_conversations", "full-sequence");
    const [first, second] = full.exchanges;
    if (first === undefined || second === undefined) throw new Error("full-sequence holds three exchanges.");
    const page = { account: { id: "a" }, items: [{ id: "c-3", title: "Kim and Ada" }], next: {}, end: false, epoch: 1 };
    const rejected: ReplayCase = { ...full, id: "rejected", then: [{ follow: true, expect: { error: "UpstreamChanged" } }], exchanges: [first, { ...second, reply: { status: 200, json: page } }] };
    const { calls, filled } = await coreCalls(rejected);
    expect({ outcomes: calls.map(({ outcome }) => (outcome._tag === "error" ? outcome.error : "result")), filled }).toEqual({ outcomes: ["result", "UpstreamChanged"], filled: 1 });
  });

  test("list_messages compiles a page rule of the log entity message with stored rows, list_conversations one of the cache entity conversation without rows", () => {
    const ruleOf = (tool: string) => {
      const task = compiled.bindings[tool]?.task;
      if (task?.kind !== "listPaged" || task.pages === undefined) throw new Error(`${tool} compiles no page rule.`);
      return task.pages;
    };
    const [messages, conversations] = [ruleOf("list_messages"), ruleOf("list_conversations")];
    const message = { id: "c-1-m1", text: "Hello", sentAt: "2026-01-01T00:00:00Z", author: { id: "p-1", name: "Pat" }, direction: "in" };
    const outgoing = { id: "c-1-m2", text: "Hi", sentAt: "2026-01-01T00:01:00Z", direction: "out" };
    expect({
      messages: { entity: messages.entity, scope: messages.scope({ conversation: "c-1" }), rows: messages.rows({ items: [message, outgoing] }) },
      conversations: { entity: conversations.entity, scope: conversations.scope({}), rows: conversations.rows({ items: [{ id: "c-1", title: "Pat and Ada" }] }) },
    }).toEqual({
      messages: {
        entity: "message",
        scope: 'message{"conversation":"c-1"}',
        rows: [
          { key: "c-1-m1", body: message, text: "Hello", attribution: { author: { id: "p-1", name: "Pat" } } },
          { key: "c-1-m2", body: outgoing, text: "Hi", attribution: { author: { id: "a", name: null } } },
        ],
      },
      conversations: { entity: "conversation", scope: "conversation", rows: [] },
    });
  });
});
