import { afterEach, describe, expect, test } from "bun:test";
import type { Change } from "@ownmcp.dev/bridge-sdk/connect";
import type { FeedChange, FeedEntity } from "@ownmcp.dev/contracts/feed";
import type { Grant } from "@ownmcp.dev/contracts/grant";
import { Context, Deferred, Effect } from "effect";
import type { BridgeConnections } from "../../src/bridge/host.ts";
import { makeIntake } from "../../src/bridge/intake-commit.ts";
import { type BridgeIntegration, bridgeProvider } from "../../src/bridge/provider.ts";
import { Bridges } from "../../src/bridge/stops.ts";
import { type Carrier, type Entry, EventAuthority } from "../../src/events/authority.ts";
import { RecipeChanges } from "../../src/recipe-changes.ts";
import { chat, chatWith, readRoom } from "../bridge/chat.ts";
import { decodeChange } from "../bridge/changes.ts";
import { account as reported, batch, current } from "../bridge/intake-desk.ts";
import { closeRoutes } from "../tailscale-route/harness.ts";
import { answerOf, callers, type FeedEngine, feedsAt, others, refusalOf, written } from "./feeds.ts";

afterEach(closeRoutes);

const connections: BridgeConnections = { connection: () => Effect.die(new Error("No test here reaches a bridge.")), busy: () => undefined, health: () => Effect.succeed(undefined) };

const providerOf = (integration: BridgeIntegration) => bridgeProvider(integration, connections);

const otherChat = "other-chat";

const withChats = () => feedsAt(undefined, undefined, undefined, { a: providerOf(chatWith()), b: providerOf({ ...chatWith([{ ...readRoom, definition: { ...readRoom.definition, name: "read_other_room" } }]), id: otherChat }) });

const said = (account: string, id: string, text: string) =>
  decodeChange({ _tag: "MessageCreated", message: { id, thread: { platform: reported.platform, account, id: "garden" }, timestamp: "2026-12-01T10:00:00.000Z", contentState: "normal", author: { id: "ada", isSelf: false }, text, mentions: [], attachments: [] } });

const room = decodeChange({ _tag: "RowObserved", entity: "room", key: "r1", row: { name: "Garden" } });

const reports = (engine: FeedEngine, account: string, ...changes: ReadonlyArray<Change>) =>
  engine.stored(({ mirror, sql }) => makeIntake({ account: { ...reported, id: account }, mirror, sql, journal: { fenceOf: () => Effect.succeed(0) } }).takes(batch(changes), current), account);

const { profile: first } = callers;

const { profile: second } = others;

const kindsIn = (items: ReadonlyArray<FeedChange | FeedEntity>) => [...new Set(items.map(({ kind }) => kind))].toSorted();

const bodiesIn = (items: ReadonlyArray<FeedChange | FeedEntity>) => items.flatMap((item) => ("body" in item ? (/An invented text \d/u.exec(JSON.stringify(item.body)) ?? []) : []));

const without = (tool: string): Partial<Grant> => ({ entries: [{ kind: "account", account: "a", integration: chat, level: "read", exceptions: [tool] }] });

describe("the feed of an account of a chat bridge", () => {
  test("has the kinds of every read that an assistant may use, and no other one", async () => {
    const engine = await withChats();
    await engine.regrant(second.principal, without("list_rooms"));
    await reports(engine, "a", said("a", "one", "An invented text 1"), room);
    const kindsFor = async (caller: typeof first.caller) => kindsIn(answerOf(await engine.snapshot(caller)).entities);
    expect({ both: await kindsFor(first.caller), one: await kindsFor(second.caller) }).toEqual({ both: ["message", "room"], one: ["message"] });
  }, 60_000);

  test("has a message that the bridge reported, in a snapshot and in a read from a position before it", async () => {
    const engine = await withChats();
    const { position } = answerOf(await engine.snapshot(first.caller));
    await reports(engine, "a", said("a", "one", "An invented text 1"));
    expect({ read: bodiesIn(answerOf(await engine.read(first.caller, position)).items), snapshot: bodiesIn(answerOf(await engine.snapshot(second.caller)).entities) }).toEqual({ read: ["An invented text 1"], snapshot: ["An invented text 1"] });
  }, 60_000);

  test("closes with the stop of its bridge, for a read that runs and for one that listens, and the one of another bridge goes on", async () => {
    const engine = await withChats();
    const authority = Context.get(engine.context, EventAuthority);
    const fenced: Array<string | undefined> = [];
    const listens = (account: string, integration: string) => {
      const carrier: Carrier = {
        principal: second.principal,
        lost: Deferred.makeUnsafe<void>(),
        taken: () => undefined,
        fence: (entry: Entry) =>
          Effect.sync(() => {
            fenced.push(entry.subject?.account);
            entry.end();
          }),
        cut: Effect.void,
      };
      return authority.register(carrier, { account, integration, kinds: new Set(["message"]) });
    };
    const listening = { a: listens("a", chat), b: listens("b", otherChat) };
    const [reached, open] = [Deferred.makeUnsafe<void>(), Deferred.makeUnsafe<void>()];
    const positions = { a: answerOf(await engine.snapshot(first.caller)).position, b: answerOf(await engine.snapshot(first.caller, undefined, "b")).position };
    engine.seam.beforeAccounts = Effect.andThen(Deferred.succeed(reached, undefined), Deferred.await(open));
    const running = { a: engine.read(first.caller, positions.a), b: engine.read(first.caller, positions.b, "b") };
    await Effect.runPromise(Deferred.await(reached));
    engine.seam.beforeAccounts = Effect.void;
    Context.get(engine.context, Bridges).set([chat]);
    await engine.within(Context.get(engine.context, RecipeChanges).withdraw([], [chat]));
    await Promise.all([reports(engine, "a", said("a", "one", "An invented text 1")), reports(engine, "b", said("b", "one", "An invented text 2"))]);
    await Effect.runPromise(Deferred.succeed(open, undefined));
    const [a, b] = await Promise.all([running.a, running.b]);
    expect({ fenced, listens: [listening.a.lives(), listening.b.lives()], a: refusalOf(a), b: bodiesIn(answerOf(b).items), next: refusalOf(await engine.snapshot(first.caller)) }).toEqual({ fenced: ["a"], listens: [false, true], a: "RecipeRemoved", b: ["An invented text 2"], next: "RecipeRemoved" });
  }, 60_000);
});

test("a stored row that names no answer of the recipe stays out of the feed of its account", async () => {
  const engine = await feedsAt();
  const { position } = answerOf(await engine.snapshot(first.caller));
  const { digest: _, ...unnamed } = written("m2", "from nowhere");
  await engine.commit([written("m1", "hello"), unnamed]);
  const idsIn = (items: ReadonlyArray<FeedChange | FeedEntity>) => items.map(({ id }) => id);
  expect({ read: idsIn(answerOf(await engine.read(first.caller, position)).items), snapshot: idsIn(answerOf(await engine.snapshot(first.caller)).entities) }).toEqual({ read: ["m1"], snapshot: ["m1"] });
}, 60_000);
