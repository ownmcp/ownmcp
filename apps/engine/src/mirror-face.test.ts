import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { actions, wholeWrite } from "@ownmcp/actions/registry";
import { errorMeta } from "@ownmcp/contracts/errors";
import { Observation } from "@ownmcp/contracts/result";
import type { Grant } from "@ownmcp/contracts/grant";
import { MirrorAnswers } from "@ownmcp/core/mirror-answers";
import { type Front, serveConnection } from "@ownmcp/front/server";
import { Unicode } from "@ownmcp/mirror/unicode";
import { Context, Effect, Fiber, Layer, Ref, Result, Schema, type Scope } from "effect";
import { RpcClient, RpcServer } from "effect/rpc";
import { layerNoPlatform } from "../test/admission-seams.ts";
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
import { enrolled, enrolmentOf, fixtureSite, json, platformAt, scriptedLease, seedAccounts, storeRows } from "../test/platform-engine.ts";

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

const composed = Effect.gen(function* () {
  const root = installation();
  yield* Effect.promise(() => seedAccounts(root));
  const reads: Array<string> = [];
  const site = fixtureSite((request) => {
    if (request.operation !== "getConversation") return undefined;
    const id = new URL(request.url).pathname.split("/").at(-1) ?? "";
    reads.push(id);
    return id === "old-4" ? json(200, { account: request.account, conversation: { id: "c-4", title: "Max and Ada", legacyId: "old-4", messages: [] } }) : undefined;
  });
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
      Layer.provideMerge(Layer.merge(platformAt(root).platform, enrolmentOf(Ref.makeUnsafe<ReadonlyArray<Enrolled>>([enrolled("a")]), lease))),
      Layer.provide(Layer.succeed(Unicode)(unicode)),
    ),
  );
  const tools = new Map<string, EngineTool>();
  for (const definition of yield* Effect.provideContext(platformDefinitions, services)) tools.set(definition.name, yield* Effect.provideContext(platformToolOf(definition), services));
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
  const grant = (granted: Grant) => Effect.flatMap(Profiles, (profiles) => profiles.setGrant(granted));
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
  return {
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
    expect(seen).toEqual({
      mcp: [{ observation: { source: "live", readAt: mcpAt, attribution: unattributed } }, { observation: { source: "mirror", readAt: mcpAt, attribution: unattributed } }],
      toolCall: [{ observation: { source: "live", readAt: callAt, attribution: unattributed } }, { observation: { source: "mirror", readAt: callAt, attribution: unattributed } }],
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
      stored: { source: "mirror", readAt: viaCall, attribution: unattributed },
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
