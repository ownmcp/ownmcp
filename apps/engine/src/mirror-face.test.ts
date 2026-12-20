import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { actions, wholeWrite } from "@ownmcp/actions/registry";
import { errorMeta } from "@ownmcp/contracts/errors";
import { Observation } from "@ownmcp/contracts/result";
import type { Grant } from "@ownmcp/contracts/grant";
import { MirrorAnswers, scopeFenceOf } from "@ownmcp/core/mirror-answers";
import { type Front, serveConnection } from "@ownmcp/front/server";
import { continuationOf } from "@ownmcp/format/replay";
import { search, type SearchRequest } from "@ownmcp/mirror/search";
import { Unicode } from "@ownmcp/mirror/unicode";
import { Clock, Context, Deferred, Effect, Fiber, Layer, Result, Schema, type Scope } from "effect";
import { RpcClient, RpcServer } from "effect/rpc";
import { layerNoPlatform } from "../test/admission-seams.ts";
import { regranted } from "../test/grants.ts";
import { type Enrolled, layerAccounts } from "./accounts.ts";
import { layerActionsFor, platformToolOf } from "./actions.ts";
import { layerPlatformDispatcher, platformDefinitions } from "./dispatch.ts";
import { layerNoAccounts } from "../test/admission-seams.ts";
import { actingAs, layerProfiles, owner, Principal, Profiles } from "./profiles.ts";
import { layerSettings, SettingsStores } from "./settings.ts";
import { setSchedule } from "./settings-actions.ts";
import { type Duplex, endMarker, openSession } from "./session.ts";
import { type EngineTool, makeToolbox } from "./tools.ts";
import { unicode } from "../test/mirror-start.ts";
import { compileRecipe } from "@ownmcp/core/recipe";
import { enrolled, enrolmentOf, fixtureRecipe, fixtureSite, json, platformAt, scriptedLease, seededSite, seedAccounts, sourceWith, storeRows } from "../test/platform-engine.ts";
import { Mirror } from "./daemon.ts";
import { DeviceJournal, layerPlatform } from "./platform.ts";

const directories: Array<string> = [];

afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

const installation = () => {
  const directory = mkdtempSync(path.join(process.platform === "win32" ? tmpdir() : "/tmp", "ownmcp-mirror-face-"));
  directories.push(directory);
  return directory;
};

const grantOf = (selection: Grant["selection"]): Grant => ({ principal: { entry: "stdio", profile: "default" }, selection, newTools: "level", known: [], entries: [] });

const profile = actingAs("default");

const counted = (looked: () => void) =>
  Layer.effect(MirrorAnswers)(
    Effect.gen(function* () {
      const inner = yield* MirrorAnswers;
      return MirrorAnswers.of({ ...inner, get: (account, entity, key) => Effect.andThen(Effect.sync(looked), inner.get(account, entity, key)) });
    }),
  );

const frame = (message: object) => new TextEncoder().encode(`${JSON.stringify(message)}\n`);

const requestMeta = { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientInfo": { name: "test", version: "1.0.0" }, "io.modelcontextprotocol/clientCapabilities": {} };

type McpReply = { readonly id?: number; readonly result?: { readonly structuredContent?: unknown; readonly _meta?: { readonly [key: string]: unknown } } };

type Reply = { readonly observation?: Observation | undefined; readonly error?: string; readonly paths?: ReadonlyArray<string> | undefined };

const mcpCall = async (front: Front, name: string, args: Schema.JsonObject): Promise<Reply> => {
  const received: Array<Uint8Array> = [];
  const destroyed = Promise.withResolvers<void>();
  const frames = [frame({ jsonrpc: "2.0", id: 1, method: "server/discover", params: { _meta: requestMeta } }), frame({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name, arguments: args, _meta: requestMeta } })];
  let closeInput = () => {};
  const duplex: Duplex = {
    readable: new ReadableStream<Uint8Array>({
      start: (controller) => {
        for (const chunk of [...frames, Uint8Array.of(endMarker)]) controller.enqueue(chunk);
        closeInput = () => controller.close();
      },
    }),
    write: async (chunk) => {
      if (chunk.includes(endMarker)) closeInput();
      received.push(chunk.slice());
    },
    destroy: () => destroyed.resolve(),
  };
  const fiber = Effect.runFork(serveConnection(front, openSession(duplex, 600).streams));
  await destroyed.promise;
  await Effect.runPromise(Fiber.interrupt(fiber));
  const replies: ReadonlyArray<McpReply> = new TextDecoder()
    .decode(Uint8Array.from(received.flatMap((chunk) => [...chunk])))
    .split("\n")
    .filter((line) => line.startsWith("{"))
    .map((line) => JSON.parse(line));
  const meta = replies.find((reply) => reply.id === 2)?.result?._meta ?? {};
  if (meta[errorMeta] === undefined) return meta["ownmcp/observation"] === undefined ? {} : { observation: decodeObservation(meta["ownmcp/observation"]) };
  const { class: error, details } = decodeError(meta[errorMeta]);
  return { error, paths: details?.paths };
};

const decodeObservation = Schema.decodeUnknownSync(Observation);

const decodeError = Schema.decodeUnknownSync(Schema.Struct({ class: Schema.String, details: Schema.optionalKey(Schema.Struct({ paths: Schema.Array(Schema.String) })) }));

const rpcClient = Effect.gen(function* () {
  const onRequest = yield* wholeWrite(actions);
  const { client, write } = yield* RpcClient.makeNoSerialization(actions, { onFromClient: ({ message }): Effect.Effect<void> => server.write(0, message, { onRequest }) });
  const server = yield* RpcServer.makeNoSerialization(actions, { onFromServer: write });
  return client;
});

const legacySite = (reads: Array<string>) =>
  fixtureSite((request) => {
    if (request.operation !== "getConversation") return undefined;
    const id = new URL(request.url).pathname.split("/").at(-1) ?? "";
    reads.push(id);
    return id === "old-4" ? json(200, { account: request.account, conversation: { id: "c-4", title: "Max and Ada", legacyId: "old-4", messages: [] } }) : undefined;
  });

type Composition = {
  readonly accounts?: ReadonlyArray<string>;
  readonly seeded?: boolean;
  readonly platform?: (root: string) => ReturnType<typeof platformAt>["platform"];
  readonly fixture?: typeof seededSite;
};

const composedWith = ({ accounts = ["a"], seeded = false, platform = (root) => platformAt(root).platform, fixture = seededSite }: Composition = {}) => Effect.gen(function* () {
  const root = installation();
  yield* Effect.promise(() => seedAccounts(root, accounts.includes("b") ? accounts : [...accounts, "b"]));
  const reads: Array<string> = [];
  const site = seeded ? fixture() : legacySite(reads);
  const { lease } = scriptedLease(() => Effect.succeed(site.executor));
  let lookups = 0;
  const services = yield* Layer.build(
    layerPlatformDispatcher.pipe(
      Layer.provideMerge(Layer.mergeAll(layerAccounts, layerSettings)),
      Layer.provideMerge(
        counted(() => {
          lookups += 1;
        }),
      ),
      Layer.provideMerge(Layer.merge(platform(root), enrolmentOf(sourceWith(accounts.map((account) => enrolled(account))), lease))),
      Layer.provide(Layer.succeed(Unicode)(unicode)),
    ),
  );
  const tools = new Map<string, EngineTool>();
  for (const definition of (yield* Effect.provideContext(platformDefinitions, services)).definitions) tools.set(definition.name, yield* Effect.provideContext(platformToolOf(definition), services));
  const read = (id: string) =>
    Effect.suspend(() => {
      const tool = tools.get("get_conversation");
      if (tool === undefined) return Effect.die(new Error("No platform tool is named get_conversation."));
      const input: Schema.Json = { account: "a", id };
      return Effect.map(Effect.result(Effect.provideService(tool.run(input), Principal, profile)), (result) => (Result.isSuccess(result) ? "answered" : result.failure._tag));
    });
  const send = (conversation: string) =>
    Effect.suspend(() => {
      const tool = tools.get("send_message");
      if (tool === undefined) return Effect.die(new Error("No platform tool is named send_message."));
      const input: Schema.Json = { account: "a", conversation, text: "hi", intentId: `i-${conversation}` };
      return Effect.map(Effect.result(Effect.provideService(tool.run(input), Principal, profile)), (result) => (Result.isSuccess(result) ? "sent" : result.failure._tag));
    });
  const grant = regranted;
  const settings = Context.get(services, SettingsStores);
  const closed = Effect.gen(function* () {
    const expectedRevision = yield* settings.use("a", (stores) => Effect.map(stores.schedule.show("a"), ({ revision }) => revision));
    const never = { weekdays: ["monday"], start: "00:00", end: "00:01", zone: "Etc/UTC", interval: 52, anchor: "2000-01-03" } as const;
    return yield* Effect.provideContext(setSchedule({ account: "a", rules: [{ rule: { ...never, weekdays: [...never.weekdays] } }], on: true, expectedRevision }), Context.add(services, Principal, owner));
  });
  const stored = () => storeRows(root, "a", "SELECT id FROM entity WHERE kind = 'conversation' ORDER BY id");
  const toolbox = yield* makeToolbox({ tools: [...tools.values()], resources: [] });
  const front: Front = { identity: { name: "test", version: "1.0.0" }, catalog: toolbox.catalog, dispatcher: { dispatch: (call) => Effect.provideService(toolbox.dispatcher.dispatch(call), Principal, profile) } };
  const mcp = (name: string, args: Schema.JsonObject) => Effect.promise(() => mcpCall(front, name, args));
  const client = yield* Effect.provide(rpcClient, layerActionsFor(owner).pipe(Layer.provide(Layer.merge(layerNoPlatform, Layer.succeedContext(services)))));
  const toolCall = (payload: Parameters<typeof client["tool call"]>[0]) =>
    Effect.map(Effect.result(client["tool call"](payload)), (result): Reply =>
      Result.isSuccess(result) ? { observation: result.success.observation } : { error: result.failure._tag, paths: "paths" in result.failure ? result.failure.paths : undefined },
    );
  const called = (payload: Parameters<typeof client["tool call"]>[0]) => Effect.orDie(client["tool call"](payload));
  const mirror = Context.get(services, Mirror);
  const searched = (account: string, request: Omit<SearchRequest, "accounts"> & { readonly scopes: ReadonlyArray<string> }) =>
    mirror._tag === "Started" ? Effect.orDie(mirror.handles.borrow(account, (held) => Effect.provideService(search({ ...request, accounts: [{ account, scopes: request.scopes, mirror: held.mirror }] }), Unicode, unicode))) : Effect.die(new Error(`The mirror is ${mirror._tag}.`));
  const scopeEpoch = (account: string, entity: string) => Context.get(services, DeviceJournal).use((journal) => Effect.orDie(journal.fenceOf(account, scopeFenceOf(entity))));
  return {
    root,
    called,
    searched,
    scopeEpoch,
    read,
    send,
    grant,
    closed,
    stored,
    mcp,
    toolCall,
    reads: () => [...reads],
    lookups: () => lookups,
    requests: () => site.requests().filter((operation) => operation === "getConversation").length,
    mutations: site.mutations,
  };
});

const composed = composedWith();

const run = <A, E>(program: Effect.Effect<A, E, Scope.Scope>) => {
  const root = installation();
  writeFileSync(path.join(root, "profiles.json"), JSON.stringify({ profiles: [{ id: "default", desktopControl: true }] }));
  return Effect.runPromise(Effect.scoped(program).pipe(Effect.provide(layerProfiles(path.join(root, "profiles.json")).pipe(Layer.provide(layerNoAccounts)))));
};

describe("a recipe read with a mirror rule through the platform tool", () => {
  test("a profile whose grant was revoked gets GrantDenied for an entry the mirror holds fresh, and the call looks up no stored answer", async () => {
    const seen = await run(
      Effect.gen(function* () {
        const { read, grant, lookups, requests } = yield* composed;
        yield* grant(grantOf({ kind: "allAccounts", defaultLevel: "readWrite" }));
        const live = yield* read("c-1");
        const stored = yield* read("c-1");
        const before = { lookups: lookups(), requests: requests() };
        yield* grant(grantOf({ kind: "namedAccounts" }));
        const revoked = yield* read("c-1");
        return { live, stored, before, revoked, lookups: lookups() - before.lookups, requests: requests() - before.requests };
      }),
    );
    expect(seen).toEqual({ live: "answered", stored: "answered", before: { lookups: 2, requests: 1 }, revoked: "GrantDenied", lookups: 0, requests: 0 });
  });

  test("a read by a legacy id stores nothing, so after a write to the conversation the next read by that id reaches the platform", async () => {
    const seen = await run(
      Effect.gen(function* () {
        const { read, send, grant, stored, reads } = yield* composed;
        yield* grant(grantOf({ kind: "allAccounts", defaultLevel: "readWrite" }));
        yield* read("old-4");
        yield* read("c-4");
        yield* read("c-4");
        const sent = yield* send("c-4");
        const legacy = yield* read("old-4");
        return { sent, legacy, reads: reads(), stored: stored() };
      }),
    );
    expect(seen).toEqual({ sent: "sent", legacy: "answered", reads: ["old-4", "c-4", "old-4"], stored: [] });
  });

  test("an entry the mirror holds fresh is answered outside the account's schedule, and an entry it does not hold is refused", async () => {
    const seen = await run(
      Effect.gen(function* () {
        const { read, grant, closed, requests } = yield* composed;
        yield* grant(grantOf({ kind: "allAccounts", defaultLevel: "readWrite" }));
        yield* read("c-1");
        yield* closed;
        const sent = requests();
        return { held: yield* read("c-1"), missing: yield* read("c-2"), requests: requests() - sent };
      }),
    );
    expect(seen).toEqual({ held: "answered", missing: "OutsideSchedule", requests: 0 });
  });
});

const allAccounts = grantOf({ kind: "allAccounts", defaultLevel: "readWrite" });

const unattributed = { author: null };

describe("the observation of a recipe read on MCP and on tool call", () => {
  test("B3 a first read names the live source and its read time, and a second read names the mirror with the first read time and author, with no second request", async () => {
    const seen = await run(
      Effect.gen(function* () {
        const { mcp, toolCall, grant, requests } = yield* composed;
        yield* grant(allAccounts);
        const live = yield* mcp("get_conversation", { account: "a", id: "c-1" });
        yield* Effect.sleep("20 millis");
        const mirrored = yield* mcp("get_conversation", { account: "a", id: "c-1" });
        const called = yield* toolCall({ tool: "get_conversation", account: "a", input: { id: "c-2" } });
        yield* Effect.sleep("20 millis");
        const calledAgain = yield* toolCall({ tool: "get_conversation", account: "a", input: { id: "c-2" } });
        return { mcp: [live, mirrored], toolCall: [called, calledAgain], requests: requests() };
      }),
    );
    const mcpAt = seen.mcp[0]?.observation?.readAt ?? 0;
    const callAt = seen.toolCall[0]?.observation?.readAt ?? 0;
    const rows = (conversation: string) => [{ key: `${conversation}-m1`, attribution: { author: { id: "p-1", name: "Pat" } } }];
    expect(seen).toEqual({
      mcp: [{ observation: { source: "live", readAt: mcpAt, attribution: unattributed, rows: rows("c-1") } }, { observation: { source: "mirror", readAt: mcpAt, attribution: unattributed, rows: rows("c-1") } }],
      toolCall: [{ observation: { source: "live", readAt: callAt, attribution: unattributed, rows: rows("c-2") } }, { observation: { source: "mirror", readAt: callAt, attribution: unattributed, rows: rows("c-2") } }],
      requests: 2,
    });
  });

  test("B4 fresh: true reads the site past a fresh stored answer on both faces and stores its own read, and outside the schedule it is refused with no request", async () => {
    const seen = await run(
      Effect.gen(function* () {
        const { mcp, toolCall, grant, closed, requests } = yield* composed;
        yield* grant(allAccounts);
        const first = yield* mcp("get_conversation", { account: "a", id: "c-1" });
        yield* Effect.sleep("20 millis");
        const viaMcp = yield* mcp("get_conversation", { account: "a", id: "c-1", fresh: true });
        yield* Effect.sleep("20 millis");
        const viaCall = yield* toolCall({ tool: "get_conversation", account: "a", input: { id: "c-1" }, fresh: true });
        const open = requests();
        yield* closed;
        const refused = [yield* mcp("get_conversation", { account: "a", id: "c-1", fresh: true }), yield* toolCall({ tool: "get_conversation", account: "a", input: { id: "c-1" }, fresh: true })];
        const stored = yield* mcp("get_conversation", { account: "a", id: "c-1" });
        return { first, viaMcp, viaCall, open, refused, stored, closed: requests() - open };
      }),
    );
    const [first, viaMcp, viaCall] = [seen.first.observation?.readAt ?? 0, seen.viaMcp.observation?.readAt ?? 0, seen.viaCall.observation?.readAt ?? 0];
    expect({ sources: [seen.viaMcp.observation?.source, seen.viaCall.observation?.source], later: [viaMcp > first, viaCall > viaMcp], open: seen.open, refused: seen.refused, stored: seen.stored.observation, closed: seen.closed }).toEqual({
      sources: ["live", "live"],
      later: [true, true],
      open: 3,
      refused: [
        { error: "OutsideSchedule", paths: undefined },
        { error: "OutsideSchedule", paths: undefined },
      ],
      stored: { source: "mirror", readAt: viaCall, attribution: unattributed, rows: [{ key: "c-1-m1", attribution: { author: { id: "p-1", name: "Pat" } } }] },
      closed: 0,
    });
  });

  test("a fresh that is no boolean is refused at /fresh, and a write with fresh: false is refused at /fresh on both faces, with nothing sent", async () => {
    const seen = await run(
      Effect.gen(function* () {
        const { mcp, toolCall, grant, requests, mutations } = yield* composed;
        yield* grant(allAccounts);
        const loose = yield* mcp("get_conversation", { account: "a", id: "c-1", fresh: "yes" });
        const viaMcp = yield* mcp("send_message", { account: "a", conversation: "c-1", text: "hi", intentId: "i-mcp", fresh: false });
        const viaCall = yield* toolCall({ tool: "send_message", account: "a", input: { conversation: "c-1", text: "hi" }, intentId: "i-call", fresh: false });
        return { loose, viaMcp, viaCall, requests: requests(), mutations: mutations() };
      }),
    );
    expect(seen).toEqual({
      loose: { error: "InputInvalid", paths: ["/fresh"] },
      viaMcp: { error: "InputInvalid", paths: ["/fresh"] },
      viaCall: { error: "InputInvalid", paths: ["/fresh"] },
      requests: 0,
      mutations: 0,
    });
  });
});

const isRecord = (value: Schema.Json | undefined): value is Schema.JsonObject => typeof value === "object" && value !== null && !Array.isArray(value);

const continuationIn = (result: Schema.Json) => {
  const continuation = isRecord(result) ? result["continuation"] : undefined;
  return typeof continuation === "string" ? continuation : undefined;
};

const itemsIn = (result: Schema.Json) => {
  const items = isRecord(result) ? result["items"] : undefined;
  return Array.isArray(items) ? items.flatMap((item) => (isRecord(item) && typeof item["id"] === "string" ? [item["id"]] : [])) : [];
};

const author = (id: string, name: string | null) => ({ author: { id, name } });

describe("list coverage and log rows through the platform tool", () => {
  test("B1 two pages of list_conversations on account c store one membership range from 0 to the first page's read time at the scope fence epoch and no conversation row, and a known title gets no negative", async () => {
    const seen = await run(
      Effect.gen(function* () {
        const { called, grant, root, searched, scopeEpoch } = yield* composedWith({ accounts: ["a", "c"], seeded: true });
        yield* grant(allAccounts);
        const first = yield* called({ tool: "list_conversations", account: "c", input: {} });
        yield* Effect.sleep("5 millis");
        const second = yield* called({ tool: "list_conversations", account: "c", input: { continuation: continuationIn(first.result) ?? "" } });
        const startedAt = first.observation?.readAt ?? -1;
        const known = yield* searched("c", { query: "Pat and Cy", scopes: ["conversation"], interval: { start: 0, end: startedAt } });
        return {
          items: [itemsIn(first.result).length, itemsIn(second.result).length],
          later: (second.observation?.readAt ?? 0) > startedAt,
          coverage: storeRows(root, "c", "SELECT scope, entity, kind, start, end, fence_epoch FROM coverage"),
          expected: [["conversation", "conversation", "membership", 0, startedAt, yield* scopeEpoch("c", "conversation")]],
          conversations: storeRows(root, "c", "SELECT count(*) FROM entity WHERE kind = 'conversation'"),
          known: { hits: known.hits.length, negative: known.negative },
        };
      }),
    );
    expect(seen).toEqual({ items: [15, 1], later: true, coverage: seen.expected, expected: seen.expected, conversations: [[0]], known: { hits: 0, negative: false } });
  });

  test("B2 the second page of list_conversations under a continuation the adapter never issued stores no coverage", async () => {
    const seen = await run(
      Effect.gen(function* () {
        const { called, grant, root } = yield* composedWith({ accounts: ["a", "c"], seeded: true });
        yield* grant(allAccounts);
        const foreign = continuationOf("listConversations", JSON.stringify({ account: "c", device: "device-1", generation: 0, input: {}, cursor: "15" }));
        const page = yield* called({ tool: "list_conversations", account: "c", input: { continuation: foreign } });
        return { items: itemsIn(page.result), coverage: storeRows(root, "c", "SELECT scope FROM coverage") };
      }),
    );
    expect(seen).toEqual({ items: ["c-16"], coverage: [] });
  });

  test("B3 a send_message to c-1 between the two pages of list_conversations on account c leaves no coverage", async () => {
    const seen = await run(
      Effect.gen(function* () {
        const { called, grant, root } = yield* composedWith({ accounts: ["a", "c"], seeded: true });
        yield* grant(allAccounts);
        const first = yield* called({ tool: "list_conversations", account: "c", input: {} });
        const sent = yield* called({ tool: "send_message", account: "c", input: { conversation: "c-1", text: "hi" }, intentId: "i-between" });
        const second = yield* called({ tool: "list_conversations", account: "c", input: { continuation: continuationIn(first.result) ?? "" } });
        return { sent: sent.result, items: itemsIn(second.result), coverage: storeRows(root, "c", "SELECT scope FROM coverage") };
      }),
    );
    expect(seen).toEqual({ sent: { id: "c-1-m4" }, items: ["c-16"], coverage: [] });
  });

  const listed = (called: Effect.Success<ReturnType<typeof composedWith>>["called"], conversation: string) =>
    Effect.gen(function* () {
      const first = yield* called({ tool: "list_messages", account: "a", input: { conversation } });
      const second = yield* called({ tool: "list_messages", account: "a", input: { conversation, continuation: continuationIn(first.result) ?? "" } });
      return [...itemsIn(first.result), ...itemsIn(second.result)];
    });

  test("B5 both pages of list_messages on c-1 and on c-3 of account a store log rows of kind message in the thread scope with the peer, the subject for an outgoing row without author, and null", async () => {
    const seen = await run(
      Effect.gen(function* () {
        const { called, grant, root } = yield* composedWith({ seeded: true });
        yield* grant(allAccounts);
        const listedIds = [yield* listed(called, "c-1"), yield* listed(called, "c-3")];
        return {
          listedIds,
          rows: storeRows(root, "a", "SELECT id, class, scope, attribution FROM entity WHERE kind = 'message' AND id <> 'marker-a' ORDER BY id").map(([id, kind, scope, attribution]) => [id, kind, scope, JSON.parse(String(attribution))]),
          coverage: storeRows(root, "a", "SELECT scope, kind FROM coverage ORDER BY scope"),
        };
      }),
    );
    const thread = (conversation: string) => `message${JSON.stringify({ conversation })}`;
    expect(seen).toEqual({
      listedIds: [
        ["c-1-m1", "c-1-m2", "c-1-m3"],
        ["c-3-m1", "c-3-m2", "c-3-m3"],
      ],
      rows: [
        ["c-1-m1", "log", thread("c-1"), author("p-1", "Pat")],
        ["c-1-m2", "log", thread("c-1"), author("a", "Ada")],
        ["c-1-m3", "log", thread("c-1"), author("p-1", null)],
        ["c-3-m1", "log", thread("c-3"), author("p-3", "Kim")],
        ["c-3-m2", "log", thread("c-3"), author("a", null)],
        ["c-3-m3", "log", thread("c-3"), { author: null }],
      ],
      coverage: [
        [thread("c-1"), "searchable"],
        [thread("c-3"), "searchable"],
      ],
    });
  });

  test("B6 after a sent message and both pages of list_messages, read_receipt of the fourth id answers its projection and leaves all four message log rows with their postings", async () => {
    const seen = await run(
      Effect.gen(function* () {
        const { called, grant, root } = yield* composedWith({ seeded: true });
        yield* grant(allAccounts);
        const sent = yield* called({ tool: "send_message", account: "a", input: { conversation: "c-1", text: "Zebra hello" }, intentId: "i-zebra" });
        const listedIds = yield* listed(called, "c-1");
        const receipt = yield* called({ tool: "read_receipt", account: "a", input: { id: "c-1-m4" } });
        return {
          sent: sent.result,
          listedIds,
          receipt: receipt.result,
          rows: storeRows(root, "a", "SELECT id, class FROM entity WHERE kind = 'message' AND id <> 'marker-a' ORDER BY id"),
          posted: storeRows(root, "a", "SELECT id FROM entity WHERE kind = 'message' AND id <> 'marker-a' AND entry IN (SELECT entry FROM search_text_a UNION SELECT entry FROM search_text_b) ORDER BY id"),
        };
      }),
    );
    expect(seen).toEqual({
      sent: { id: "c-1-m4" },
      listedIds: ["c-1-m1", "c-1-m2", "c-1-m3", "c-1-m4"],
      receipt: { id: "c-1-m4", conversationId: "c-1" },
      rows: [
        ["c-1-m1", "log"],
        ["c-1-m2", "log"],
        ["c-1-m3", "log"],
        ["c-1-m4", "log"],
      ],
      posted: [["c-1-m1"], ["c-1-m2"], ["c-1-m3"], ["c-1-m4"]],
    });
  });

  test("B8 list_messages and get_conversation name each row's author in the observation on MCP and on tool call, live and from the mirror", async () => {
    const seen = await run(
      Effect.gen(function* () {
        const { called, mcp, toolCall, grant } = yield* composedWith({ seeded: true });
        yield* grant(allAccounts);
        const first = yield* called({ tool: "list_messages", account: "a", input: { conversation: "c-3" } });
        const continuation = continuationIn(first.result) ?? "";
        const pages = {
          mcp: [yield* mcp("list_messages", { account: "a", conversation: "c-3" }), yield* mcp("list_messages", { account: "a", conversation: "c-3", continuation })].map(({ observation }) => observation?.rows),
          toolCall: [first.observation?.rows, (yield* toolCall({ tool: "list_messages", account: "a", input: { conversation: "c-3", continuation } })).observation?.rows],
        };
        const nested = {
          mcp: [yield* mcp("get_conversation", { account: "a", id: "c-3" }), yield* mcp("get_conversation", { account: "a", id: "c-3" })].map(({ observation }) => [observation?.source, observation?.rows]),
          toolCall: [yield* toolCall({ tool: "get_conversation", account: "a", input: { id: "c-3" } })].map(({ observation }) => [observation?.source, observation?.rows]),
        };
        return { pages, nested };
      }),
    );
    const peer = { key: "c-3-m1", attribution: author("p-3", "Kim") };
    const self = { key: "c-3-m2", attribution: author("a", null) };
    const none = { key: "c-3-m3", attribution: { author: null } };
    expect(seen).toEqual({
      pages: { mcp: [[peer, self], [none]], toolCall: [[peer, self], [none]] },
      nested: {
        mcp: [
          ["live", [peer, self, none]],
          ["mirror", [peer, self, none]],
        ],
        toolCall: [["mirror", [peer, self, none]]],
      },
    });
  });
});

const ahead = (clock: Clock.Clock, skew: number): Clock.Clock => ({
  sleep: (duration) => clock.sleep(duration),
  currentTimeMillisUnsafe: () => clock.currentTimeMillisUnsafe() + skew,
  currentTimeMillis: Effect.map(clock.currentTimeMillis, (time) => time + skew),
  currentTimeNanosUnsafe: () => clock.currentTimeNanosUnsafe(),
  currentTimeNanos: clock.currentTimeNanos,
  monotonicTimeNanosUnsafe: () => clock.monotonicTimeNanosUnsafe(),
  monotonicTimeNanos: clock.monotonicTimeNanos,
});

describe("a sent message and the thread coverage", () => {
  test("after a send to c-1, a search of c-1 up to the sent time gets no negative while the engine clock runs 60 s ahead, and the next pass finds the message", async () => {
    const seen = await run(
      Clock.clockWith((clock) =>
        Effect.provideService(
          Effect.gen(function* () {
            const { called, grant, searched, scopeEpoch } = yield* composedWith({ seeded: true });
            yield* grant(allAccounts);
            const scope = `message${JSON.stringify({ conversation: "c-1" })}`;
            const pass = Effect.gen(function* () {
              const first = yield* called({ tool: "list_messages", account: "a", input: { conversation: "c-1" } });
              yield* called({ tool: "list_messages", account: "a", input: { conversation: "c-1", continuation: continuationIn(first.result) ?? "" } });
              return first.observation?.readAt ?? -1;
            });
            const until = (end: number) => searched("a", { query: "Zebra canary", scopes: [scope], interval: { start: 0, end } });
            const end = yield* pass;
            const before = { negative: (yield* until(end)).negative, fence: yield* scopeEpoch("a", "message") };
            yield* called({ tool: "send_message", account: "a", input: { conversation: "c-1", text: "Zebra canary" }, intentId: "i-canary" });
            const live = yield* called({ tool: "get_conversation", account: "a", input: { id: "c-1" }, fresh: true });
            const messages = isRecord(live.result) ? live.result["messages"] : undefined;
            const sent = Array.isArray(messages) ? messages.find((message) => isRecord(message) && message["text"] === "Zebra canary") : undefined;
            const sentAt = isRecord(sent) && typeof sent["sentAt"] === "string" ? Date.parse(sent["sentAt"]) : Number.NaN;
            const after = yield* until(sentAt + 1);
            yield* pass;
            const next = yield* until(sentAt + 1);
            return {
              sentInRange: sentAt < end,
              before,
              raised: (yield* scopeEpoch("a", "message")) > before.fence,
              after: { hits: after.hits.length, negative: after.negative },
              next: next.hits.map(({ id }) => id),
            };
          }),
          Clock.Clock,
          ahead(clock, 60_000),
        ),
      ),
    );
    expect(seen).toEqual({ sentInRange: true, before: { negative: true, fence: 0 }, raised: true, after: { hits: 0, negative: false }, next: ["c-1-m4"] });
  });

  test("every fixture write that appends a message invalidates the message entity", () => {
    const { bindings } = Result.getOrThrow(compileRecipe(fixtureRecipe, { account: "a", device: "", generation: 0, subject: "a" }));
    const invalidated = (tool: string) => {
      const binding = bindings[tool];
      return binding !== undefined && "invalidates" in binding ? (binding.invalidates ?? []).map(({ entity }) => entity) : [];
    };
    expect(Object.fromEntries(["send_message", "post_message", "send_transport"].map((tool) => [tool, invalidated(tool)]))).toEqual({
      send_message: ["conversation", "message"],
      post_message: ["conversation", "message"],
      send_transport: ["conversation", "message"],
    });
  });
});

describe("a page fill beside a send that holds its scope lock", () => {
  for (const kind of ["put", "membership", "searchable"] as const) {
    test(`a fill started after a send withdrew its rows adds nothing at its ${kind}, and a search for Message 1 finds no new hit after the settlement`, async () => {
      const seen = await run(
        Effect.gen(function* () {
          const withdrawn = yield* Deferred.make<void>();
          const dispatch = yield* Deferred.make<void>();
          const checked = yield* Deferred.make<void>();
          const release = yield* Deferred.make<void>();
          const transported = yield* Deferred.make<void>();
          let armed = false;
          let active = false;
          let invalidations = 0;
          let checks = 0;
          const account = kind === "membership" ? "c" : "a";
          const entity = kind === "membership" ? "conversation" : "message";
          const checkpoint = Effect.suspend(() => (!armed || checks++ !== 0 ? Effect.void : Effect.andThen(Deferred.succeed(checked, undefined), Deferred.await(release))));
          const platform = (root: string) => {
            const { place } = platformAt(root);
            return layerPlatform({
              ...place,
              stores: {
                ...place.stores,
                mirror: (...args) => (key) =>
                  Effect.map(place.stores.mirror(...args)(key), (held) => ({
                    ...held,
                    mirror: {
                      ...held.mirror,
                      invalidate: (kindOf, id) =>
                        Effect.tap(held.mirror.invalidate(kindOf, id), () =>
                          !active || kindOf !== "message" || invalidations++ !== 0 ? Effect.void : Effect.andThen(Deferred.succeed(withdrawn, undefined), Deferred.await(dispatch)),
                        ),
                      put: (row) => (kind === "put" ? Effect.andThen(checkpoint, held.mirror.put(row)) : held.mirror.put(row)),
                      verified: (range) => (kind === range.kind ? Effect.andThen(checkpoint, held.mirror.verified(range)) : held.mirror.verified(range)),
                    },
                  })),
              },
            });
          };
          const fixture = () => {
            const site = seededSite();
            return { ...site, executor: { ...site.executor, write: (request: Parameters<typeof site.executor.write>[0]) => Effect.tap(site.executor.write(request), () => Deferred.succeed(transported, undefined)) } };
          };
          const { called, grant, root, scopeEpoch, searched } = yield* composedWith({ accounts: ["a", "c"], seeded: true, platform, fixture });
          yield* grant(allAccounts);
          const list = (continuation?: string) =>
            called({ tool: kind === "membership" ? "list_conversations" : "list_messages", account, input: { ...(kind === "membership" ? {} : { conversation: "c-1" }), ...(continuation === undefined ? {} : { continuation }) } });
          const continuation = kind === "put" ? undefined : continuationIn((yield* list()).result);
          if (kind !== "put" && continuation === undefined) return yield* Effect.die(new Error("The fixture returned no continuation."));
          const state = () => ({
            rows: storeRows(root, account, "SELECT id, fence_epoch FROM entity WHERE kind = 'message' AND id NOT LIKE 'marker-%' ORDER BY id"),
            ranges: storeRows(root, account, "SELECT kind, fence_epoch FROM coverage ORDER BY kind"),
          });
          const hits = Effect.map(searched(account, { query: "Message 1", scopes: [`message${JSON.stringify({ conversation: "c-1" })}`], interval: { start: 0, end: Date.now() + 60_000 } }), (found) => [...new Set(found.hits.map(({ id }) => id))]);
          const epoch = yield* scopeEpoch(account, entity);
          const before = { ...state(), hits: yield* hits };
          active = true;
          const writer = yield* Effect.forkChild(called({ tool: "send_message", account, input: { conversation: "c-1", text: "Window canary" }, intentId: `i-window-${kind}` }));
          yield* Deferred.await(withdrawn);
          armed = true;
          const fill = yield* Effect.forkChild(list(continuation));
          yield* Effect.result(Effect.timeout(Deferred.await(checked), "1 second"));
          yield* Deferred.succeed(dispatch, undefined);
          yield* Deferred.await(transported);
          yield* Deferred.succeed(release, undefined);
          yield* Fiber.join(fill);
          const sent = yield* Fiber.join(writer);
          return { sent: sent.result, raised: (yield* scopeEpoch(account, entity)) - epoch, before, after: { ...state(), hits: yield* hits } };
        }),
      );
      expect(seen).toEqual({ sent: { id: "c-1-m4" }, raised: 2, before: seen.before, after: seen.before });
    });
  }
});
