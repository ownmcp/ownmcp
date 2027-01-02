import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Connection } from "@ownmcp.dev/bridge-sdk/connect";
import type { WriteOutcome } from "@ownmcp.dev/bridge-sdk/post";
import { AccountList, IntegrationActions, IntegrationList } from "@ownmcp.dev/contracts/grant";
import { Effect, Exit, Layer, Option, Result, Schema, Scope, Stream } from "effect";
import { chat, chatWith, listRooms, postToRoom, readRoom, room } from "../../test/bridge/chat.ts";
import { chatPort, portOver } from "../../test/bridge/port.ts";
import { actionOver, callAction, enrolled, enrolmentOf, fixtureLogo, fixtureRecipe, fixtureSite, integration, platformAt, runDaemon, scriptedLease, seedAccounts, sourceWith, testEndpoint } from "../../test/platform-engine.ts";
import type { Enrolled } from "../accounts.ts";
import { makeOffered } from "../offered.ts";
import { layerNoRecipes, Recipes } from "../accounts.ts";
import { BridgeConnections, noConnections } from "./host.ts";
import { type BridgeIntegration, bridgeProvider, layerBridges } from "./provider.ts";
import { Bridges, type BridgeStops, bridgeStops } from "./stops.ts";

const closers: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const close of closers.splice(0).toReversed()) await close();
});

const inRoom = (account: string, paused = false): Enrolled => ({ account, integration: chat, connection: 1, paused, bindings: [], folder: undefined });

const startedOver = async (held: BridgeIntegration, port: BridgeConnections, rooms: ReadonlyArray<string>, stops: BridgeStops = bridgeStops([])) => {
  const root = mkdtempSync(path.join(process.platform === "win32" ? tmpdir() : "/tmp", "ownmcp-bridge-"));
  closers.push(async () => rmSync(root, { recursive: true, force: true }));
  const site = fixtureSite();
  const { lease, acquired } = scriptedLease(() => Effect.succeed(site.executor));
  await seedAccounts(root, ["a", ...rooms]);
  const target = testEndpoint(root);
  const bridges = Layer.merge(layerBridges([held]).pipe(Layer.provide(Layer.succeed(BridgeConnections)(port))), Layer.succeed(Bridges)(stops));
  const daemon = runDaemon(platformAt(root).place, target, undefined, Layer.merge(enrolmentOf(sourceWith([enrolled("a"), ...rooms.map((account) => inRoom(account))]), lease), bridges));
  await daemon.announced;
  closers.push(() => daemon.stop());
  return { site, target, acquired, daemon };
};

const started = async (held: BridgeIntegration = chatWith()) => {
  const scope = Effect.runSync(Scope.make());
  closers.push(() => Effect.runPromise(Scope.close(scope, Exit.void)));
  const opened = await Effect.runPromise(Scope.provide(chatPort(["c"]), scope));
  return { ...opened, ...(await startedOver(held, opened.port, ["c"])) };
};

const post = { room, text: "Hello" };

describe("a bridge and a recipe in one engine", () => {
  test("each call ends at its own provider, and only the call of the site takes a browser", async () => {
    const { service, site, target, acquired, open } = await started();
    await Effect.runPromise(service.play({ _tag: "AnswerHeld", operation: "list_rooms", answer: { rooms: [room] } }));
    const answers = [
      await actionOver(target, "tool call", { tool: "whoami", account: "a", input: {} }),
      await actionOver(target, "tool call", { tool: "list_rooms", account: "c", input: {} }),
      await actionOver(target, "tool call", { tool: "post_to_room", account: "c", input: post, intentId: "one" }),
      await actionOver(target, "tool call", { tool: "whoami", account: "c", input: {} }),
    ];
    expect(answers.map((answer) => (Result.isSuccess(answer) ? "answer" : answer.failure._tag))).toEqual(["answer", "answer", "answer", "GrantDenied"]);
    expect({ site: site.requests().length, rooms: service.count("/ask"), posts: service.count("/send"), browsers: acquired(), open: open() }).toEqual({ site: 1, rooms: 1, posts: 1, browsers: ["a"], open: 0 });
  });

  test("the list of sites says that a bridge is switched off until it is on again", async () => {
    const stops = bridgeStops([]);
    const { port } = portOver(new Map());
    const { target } = await startedOver(chatWith(), port, ["c"], stops);
    const listed = async () => Schema.decodeUnknownSync(Schema.toType(IntegrationList))(await callAction(target, "integration list", {})).integrations.map(({ integration: id, switchedOff }) => [id, switchedOff]);
    const before = await listed();
    stops.set([chat]);
    const during = await listed();
    stops.set([]);
    expect({ before: Object.fromEntries(before), during: Object.fromEntries(during), after: await listed() }).toEqual({ before: { [integration]: undefined, [chat]: undefined }, during: { [integration]: undefined, [chat]: true }, after: before });
  });

  test("two accounts of one bridge each reach their own connection, wait for their own queue and have the limits of the bridge", async () => {
    const posts: Array<string> = [];
    const connectionOf = (account: string): Connection => ({
      events: Stream.empty,
      post: ({ id }) => Effect.sync((): WriteOutcome => (posts.push(account), { _tag: "Submitted", request: id })),
      operations: { list_rooms: { effect: "read", run: () => Effect.succeed({ rooms: [account] }) } },
    });
    const { port, fill } = portOver(new Map(["c", "d"].map((account) => [account, connectionOf(account)])));
    const { target } = await startedOver(chatWith([listRooms, postToRoom]), port, ["c", "d"]);
    const rooms = async (account: string) => {
      const answer = await actionOver(target, "tool call", { tool: "list_rooms", account, input: {} });
      return Result.isSuccess(answer) ? answer.success : answer.failure._tag;
    };
    const own = (account: string): unknown => expect.objectContaining({ result: { rooms: [account] } });
    const read = [await rooms("c"), await rooms("d"), await rooms("c")];
    await actionOver(target, "tool call", { tool: "post_to_room", account: "d", input: post, intentId: "one" });
    const limits = await actionOver(target, "limit show", { account: "d" });
    fill("c", { until: Date.now() + 60_000, untilOrigin: "core" });
    expect({ read, posts, limits: Result.isSuccess(limits), busy: [await rooms("c"), await rooms("d")] }).toEqual({ read: [own("c"), own("d"), own("c")], posts: ["d"], limits: true, busy: ["DeviceBusy", own("d")] });
  });

  test("the lists of the engine show both, and the sign-in of the bridge runs in steps", async () => {
    const { target } = await started();
    const listed = Schema.decodeUnknownSync(IntegrationList)(await callAction(target, "integration list", {}));
    expect(listed.integrations.filter(({ integration: id }) => id === chat || id === integration).map(({ integration: id, auth }) => [id, auth])).toEqual(expect.arrayContaining([[chat, "steps"], [integration, "browserSession"]]));
    const actions = Schema.decodeUnknownSync(IntegrationActions)(await callAction(target, "integration actions", { integration: chat }));
    expect(actions.actions.map(({ name, effect, origins, entities }) => ({ name, effect, origins, entities }))).toContainEqual({ name: "read_room", effect: "read", origins: ["bridge:chat"], entities: [{ id: "message" }] });
  });

  test("an account without a label of its own is listed with the name of its bridge", async () => {
    const { target } = await started();
    const { accounts } = Schema.decodeUnknownSync(AccountList)(await callAction(target, "account list", {}));
    expect(accounts.filter(({ integration: id }) => id === chat).map(({ label, integrationInstalled }) => ({ label, integrationInstalled }))).toEqual([{ label: "Fixture chat 2", integrationInstalled: true }]);
  });

  test("a client has no right to a tool whose name the site holds, so a call without an account ends at the site", async () => {
    const { target, daemon, site } = await started(chatWith([{ ...listRooms, definition: { ...listRooms.definition, name: "whoami" } }]));
    const answer = await actionOver(target, "tool call", { tool: "whoami", input: {} });
    expect(Result.isSuccess(answer) ? "answer" : answer.failure).toBe("answer");
    expect(site.requests().length).toBe(1);
    expect(daemon.logs.join("\n")).toContain("uses the tool name whoami of site");
  });
});

const recipes = Effect.runSync(Effect.provide(Recipes, layerNoRecipes));

const holding = { ...recipes, of: (id: string) => (id === integration ? Option.some(fixtureRecipe) : Option.none()), logoOf: () => Option.some(fixtureLogo) };

const offeredTo = (accounts: ReadonlyArray<Enrolled>, held: BridgeIntegration) =>
  Effect.runSync(Effect.map(makeOffered({ device: "device-1", known: Effect.succeed([]), current: Effect.succeed(accounts), changes: Stream.empty }, holding, new Map([[chat, bridgeProvider(held, noConnections)]])).current, (offers) => offers.map(({ provider, tools }) => [provider.id, Result.isSuccess(tools) ? "on" : tools.failure])));

test("two integrations with the same tool name: the later one is off, whichever kind it is", () => {
  const held = chatWith([{ ...listRooms, definition: { ...listRooms.definition, name: "whoami" } }]);
  expect(offeredTo([enrolled("a"), inRoom("c")], held)).toEqual([[integration, "on"], [chat, "uses the tool name whoami of site"]]);
  expect(offeredTo([inRoom("c"), enrolled("a")], held)).toEqual([[chat, "on"], [integration, "uses the tool name whoami of chat"]]);
});

test.each([
  ["an operation that the bridge declares nowhere", { ...listRooms, read: { ...listRooms.read, operation: "list_people" } }, "calls list_people in the tool list_rooms, and its capabilities declare no such read"],
  ["a write in place of a read", { ...listRooms, read: { ...listRooms.read, operation: "post" } }, "calls post in the tool list_rooms, and its capabilities declare no such read"],
  ["a read in place of a write", { ...postToRoom, write: { ...postToRoom.write, operation: "history" } }, "calls history in the tool post_to_room, and its capabilities declare no such write"],
  ["a download", { ...listRooms, read: { ...listRooms.read, operation: "download" } }, "calls download in the tool list_rooms, and its capabilities declare no such read"],
] as const)("a bridge whose tool names %s is off", (_, tool, reason) => {
  expect(offeredTo([inRoom("c")], chatWith([tool]))).toEqual([[chat, reason]]);
});

test("a bridge whose tool has no limits is off", () => {
  expect(offeredTo([inRoom("c")], { ...chatWith([listRooms]), costs: {} })).toEqual([[chat, "declares no limits for list_rooms of the tool list_rooms"]]);
});

test("a bridge that declares the lookup of a post and no limits for it is off once a tool posts", () => {
  const { findPost: _, ...costs } = chatWith().costs;
  expect([listRooms, postToRoom].map((tool) => offeredTo([inRoom("c")], { ...chatWith([tool]), costs }))).toEqual([[[chat, "on"]], [[chat, "declares no limits for findPost of the tool post_to_room"]]]);
});

test("a bridge with a tool whose input is no JSON object is off, and the engine keeps running", async () => {
  const { target, daemon } = await started(chatWith([{ ...listRooms, definition: { ...listRooms.definition, input: Schema.Struct({}) } }]));
  expect(Result.isSuccess(await actionOver(target, "tool call", { tool: "whoami", account: "a", input: {} }))).toBe(true);
  expect(daemon.logs.join("\n")).toContain("takes no JSON object as the input of the tool list_rooms");
});
