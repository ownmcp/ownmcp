import { describe, expect, test } from "bun:test";
import { cp, mkdir } from "node:fs/promises";
import path from "node:path";
import { ChatError } from "@ownmcp.dev/bridge-sdk";
import type { Connection } from "@ownmcp.dev/bridge-sdk/connect";
import type { WriteOutcome } from "@ownmcp.dev/bridge-sdk/post";
import type { ToolResultError } from "@ownmcp.dev/contracts/errors";
import { AccountPaused } from "@ownmcp.dev/core/executor";
import type { Journal } from "@ownmcp.dev/core/journal";
import type { Dispatched, Dispatcher, WhileOpen } from "@ownmcp.dev/core/kernel";
import { DateTime, Deferred, Effect, Fiber, Option, Result, type Schema, Stream } from "effect";
import { chatBridge } from "../../../../fixtures/chat/bridge.ts";
import { journalMigrations } from "../../../../packages/core/journal.ts";
import { advance, start, withJournal, withSql } from "../../../../packages/core/test/journal-store.ts";
import type { BridgeConnections } from "../../src/bridge/host.ts";
import { type BridgeTool, bridgeProvider } from "../../src/bridge/provider.ts";
import { chatWith, listRooms, postToRoom, readRoom, room } from "./chat.ts";
import { account, bound, browserless, dispatcherWith, type End, ends, providers, type Stage, type Written } from "./ends.ts";
import { answersOf, running, scratch } from "./kernel.ts";
import { chatPort, portOver } from "./port.ts";

const second = 1_000;

const shown = (answer: Result.Result<Dispatched, ToolResultError>) => {
  if (Result.isFailure(answer)) return answer.failure._tag;
  const { value } = answer.success;
  return typeof value === "object" && value !== null && "duplicateOf" in value ? "receipt" : "answer";
};

const latest = (journal: Journal) =>
  Effect.gen(function* () {
    const claims = yield* journal.claims;
    return Option.getOrUndefined(yield* journal.attemptOf(claims.at(-1)?.id ?? ""))?.state;
  });

const deadline = 61 * second;

const askedOnce = (dispatcher: Dispatcher, { tool, input }: Written, stage: Stage) =>
  Effect.gen(function* () {
    const asked = yield* Effect.forkChild(answersOf(dispatcher)(tool, input), { startImmediately: true });
    if (stage.end === "no answer before the deadline") {
      yield* Deferred.await(stage.reached);
      yield* advance(deadline);
    }
    return shown(yield* Fiber.join(asked));
  });

const staged = (end: End) => Effect.map(Deferred.make<void>(), (reached): Stage => ({ end, creates: 0, reached }));

const expected: { readonly [E in End]: { readonly first: string; readonly state: Effect.Success<ReturnType<typeof latest>>; readonly again: string; readonly sent: number } } = {
  accepted: { first: "answer", state: "committed", again: "receipt", sent: 1 },
  "the reply to the create is lost": { first: "OutcomeUnknown", state: "maybe_committed", again: "OutcomeUnknown", sent: 1 },
  "the reply to the last read is lost": { first: "OutcomeUnknown", state: "maybe_committed", again: "OutcomeUnknown", sent: 1 },
  "refused with a proof": { first: "RequestDenied", state: "rejected", again: "answer", sent: 2 },
  "a wait with a proof": { first: "Cooldown", state: "rejected", again: "Cooldown", sent: 1 },
  "a wait without a proof": { first: "OutcomeUnknown", state: "maybe_committed", again: "OutcomeUnknown", sent: 1 },
  "an answer over the ceiling": { first: "OutcomeUnknown", state: "maybe_committed", again: "OutcomeUnknown", sent: 1 },
  "no answer before the deadline": { first: "OutcomeUnknown", state: "maybe_committed", again: "OutcomeUnknown", sent: 1 },
};

const twice = (provider: Written, end: End, restarts: boolean) =>
  scratch((file) =>
    running(
      Effect.gen(function* () {
        const stage = yield* staged(end);
        const first = (journal: Journal, dispatcher: Dispatcher) =>
          Effect.gen(function* () {
            const answer = yield* askedOnce(dispatcher, provider, stage);
            stage.end = "accepted";
            return { first: answer, state: yield* latest(journal) };
          });
        const again = (dispatcher: Dispatcher) => Effect.map(askedOnce(dispatcher, provider, stage), (answer) => ({ again: answer, sent: stage.creates }));
        const both = (journal: Journal) => Effect.flatMap(provider.open(journal, stage), (dispatcher) => Effect.flatMap(first(journal, dispatcher), (seen) => Effect.map(again(dispatcher), (repeated) => ({ ...seen, ...repeated }))));
        if (!restarts) return yield* withJournal(file, (journal) => Effect.scoped(both(journal)), { generation: "fresh" });
        const seen = yield* withJournal(file, (journal) => Effect.scoped(Effect.flatMap(provider.open(journal, stage), (dispatcher) => first(journal, dispatcher))), { generation: "fresh" });
        const repeated = yield* withJournal(file, (journal) => Effect.scoped(Effect.andThen(journal.recover, Effect.flatMap(provider.open(journal, stage), again))));
        return { ...seen, ...repeated };
      }),
    ),
  );

const cases = Object.entries(providers).flatMap(([name, provider]) => provider.ends.map((end) => [name, end, provider] as const));

describe("the end of a write is judged alike for each provider, and an unknown one is never sent again", () => {
  test.each(cases)("%s: %s", async (_, end, provider) => {
    const [inOne, restarted] = await Promise.all([twice(provider, end, false), twice(provider, end, true)]);
    expect({ inOne, restarted }).toEqual({ inOne: expected[end], restarted: expected[end] });
  });

  test.each(Object.entries(providers))("%s: a create that was on its way when the engine ended", async (_, provider) => {
    const seen = await scratch((file) =>
      running(
        Effect.gen(function* () {
          const stage = yield* staged("no answer before the deadline");
          const copy = path.join(path.dirname(file), "after");
          yield* withJournal(file, (journal) => Effect.scoped(Effect.gen(function* () {
            const dispatcher = yield* provider.open(journal, stage);
            const asked = yield* Effect.forkChild(answersOf(dispatcher)(provider.tool, provider.input), { startImmediately: true });
            yield* Deferred.await(stage.reached);
            yield* Effect.promise(async () => {
              await mkdir(copy);
              for (const end of ["", "-wal", "-shm"]) await cp(`${file}${end}`, path.join(copy, `dispatch.sqlite${end}`)).catch(() => undefined);
            });
            yield* Fiber.interrupt(asked);
          })), { generation: "fresh" });
          stage.end = "accepted";
          return yield* withJournal(path.join(copy, "dispatch.sqlite"), (journal) => Effect.scoped(Effect.gen(function* () {
            yield* journal.recover;
            const again = yield* askedOnce(yield* provider.open(journal, stage), provider, stage);
            return { state: yield* latest(journal), again, sent: stage.creates };
          })));
        }),
      ),
    );
    expect(seen).toEqual({ state: "maybe_committed", again: "OutcomeUnknown", sent: 1 });
  });
});

type Row = { readonly [column: string]: Schema.Json };

const tables = ["claim", "claim_role", "history", "counter", "slot", "cooldown", "invalidation", "fence"] as const;

const rowsAfter = (provider: Written, end: End) =>
  scratch((file) =>
    running(
      Effect.gen(function* () {
        const stage = yield* staged(end);
        yield* withJournal(file, (journal) => Effect.scoped(Effect.flatMap(provider.open(journal, stage), (dispatcher) => askedOnce(dispatcher, provider, stage))), { generation: "fresh" });
        return yield* withSql(file, journalMigrations, (sql) =>
          Effect.gen(function* () {
            const [claim] = yield* sql<{ readonly id: string; readonly origin: string }>`SELECT id, origin FROM claim`;
            if (claim === undefined) return yield* Effect.die(new Error("The write left no claim."));
            const plain = (rows: ReadonlyArray<Row>): ReadonlyArray<Row> => JSON.parse(JSON.stringify(rows).replaceAll(claim.id, "claim").replaceAll(JSON.stringify(claim.origin), '"origin"'));
            const held: Partial<Record<(typeof tables)[number], ReadonlyArray<Row>>> = {};
            for (const table of tables) held[table] = plain(yield* sql<Row>`SELECT * FROM ${sql.literal(table)}`);
            return { origin: claim.origin, held };
          }),
        );
      }),
    ),
  );

test.each(ends)("a bridge and a provider under another tag leave the same rows in the journal: %s", async (end) => {
  const [bridge, synthetic] = await Promise.all([rowsAfter(providers.bridge, end), rowsAfter(providers.synthetic, end)]);
  expect([bridge.origin, synthetic.origin]).toEqual(["bridge:chat", "synthetic:invented"]);
  expect(bridge.held).toEqual(synthetic.held);
  const [claim] = bridge.held.claim ?? [];
  expect(claim).toMatchObject({ requests: 3, held: 0 });
  if (end === "accepted") expect(claim).toMatchObject({ charged: 3 });
  for (const role of bridge.held.claim_role ?? []) expect(role).toMatchObject({ unit: "call", charged: role["used"] });
});

type Asked = Effect.Success<ReturnType<typeof openedOver>>;

const openedOver = (journal: Journal, port: BridgeConnections, tools: ReadonlyArray<BridgeTool>, whileOpen?: WhileOpen) => {
  const provider = bridgeProvider(chatWith(tools), port);
  return Effect.map(dispatcherWith(provider, journal, provider.leaseOf(browserless, account), whileOpen === undefined ? bound : { ...bound, whileOpen }), (dispatcher) => ({ journal, ask: answersOf(dispatcher) }));
};

const over = <A>(connection: Partial<Connection>, tools: ReadonlyArray<BridgeTool>, use: (held: Asked & { readonly port: ReturnType<typeof portOver> }) => Effect.Effect<A, unknown>, whileOpen?: WhileOpen) =>
  scratch((file) =>
    running(
      withJournal(file, (journal) => Effect.scoped(Effect.gen(function* () {
        const port = portOver(new Map([[account, { events: Stream.empty, ...connection }]]));
        return yield* use({ ...(yield* openedOver(journal, port.port, tools, whileOpen)), port });
      })), { generation: "fresh" }),
    ),
  );

const overChat = <A>(network: Parameters<typeof chatPort>[1], use: (held: Asked & { readonly chat: Effect.Success<ReturnType<typeof chatPort>> }) => Effect.Effect<A, unknown>) =>
  scratch((file) =>
    running(
      withJournal(file, (journal) => Effect.scoped(Effect.gen(function* () {
        const chat = yield* chatPort([account], network);
        return yield* use({ ...(yield* openedOver(journal, chat.port, [readRoom, listRooms, postToRoom])), chat });
      })), { generation: "fresh" }),
    ),
  );

const hello = { room, text: "Hello" };

test("a write that the service answers with 400 has no known end and is sent once", async () => {
  let sent = 0;
  const seen = await overChat(
    (inner) => ({ ...inner, fetch: (address, init) => (String(address).endsWith("/send") ? ((sent += 1), Promise.resolve(new Response("", { status: 400 }))) : inner.fetch(address, init)) }),
    ({ ask, journal }) => Effect.gen(function* () {
      const first = shown(yield* ask("post_to_room", hello));
      return { first, state: yield* latest(journal), again: shown(yield* ask("post_to_room", hello)) };
    }),
  );
  expect({ ...seen, sent }).toEqual({ first: "OutcomeUnknown", state: "maybe_committed", again: "OutcomeUnknown", sent: 1 });
});

test.each([
  ["an answer that nobody can read", new ChatError.InvalidResponse({})],
  ["an unknown reason", new ChatError.Unknown({})],
  ["an error of the server", new ChatError.PlatformUnavailable({ retry: "retry" })],
  ["a lost answer", new ChatError.Transport({ retry: "uncertain" })],
] as const)("a write that a bridge calls refused after %s has no known end and is sent once", async (_, reason) => {
  let sent = 0;
  const connection: Partial<Connection> = { post: ({ id }) => Effect.sync((): WriteOutcome => ((sent += 1), { _tag: "Rejected", request: id, reason })) };
  const seen = await over(connection, [postToRoom], ({ ask, journal }) => Effect.gen(function* () {
    const first = shown(yield* ask("post_to_room", hello));
    return { first, state: yield* latest(journal), again: shown(yield* ask("post_to_room", hello)) };
  }));
  expect({ ...seen, sent }).toEqual({ first: "OutcomeUnknown", state: "maybe_committed", again: "OutcomeUnknown", sent: 1 });
});

describe("a slow read before a write", () => {
  const slowly = (optional: { readonly optional?: true }) => {
    const seen: Array<string> = [];
    const away = new ChatError.ChatError({ platform: "invented", op: "getThread", reason: new ChatError.PlatformUnavailable({ retry: "retry" }) });
    const connection: Partial<Connection> = {
      getThread: () => Effect.andThen(Effect.sleep("5 seconds"), Effect.fail(away)).pipe(Effect.ensuring(Effect.sync(() => void seen.push("the read ended")))),
      post: ({ id }) => Effect.sync((): WriteOutcome => (seen.push("sent"), { _tag: "Submitted", request: id })),
    };
    const tool: BridgeTool = { ...postToRoom, before: { operation: "getThread", input: () => ({ thread: room }), ...optional } };
    return over(connection, [tool], ({ ask, journal }) => Effect.gen(function* () {
      const asked = yield* Effect.forkChild(ask("post_to_room", hello), { startImmediately: true });
      while (asked.pollUnsafe() === undefined) yield* Effect.andThen(advance(second), Effect.promise(() => Bun.sleep(1)));
      return { answer: shown(yield* Fiber.join(asked)), state: yield* latest(journal), seen };
    }));
  };

  test("has ended before the write is sent when the tool can do without it", async () => {
    expect(await slowly({ optional: true })).toEqual({ answer: "answer", state: "committed", seen: ["the read ended", "sent"] });
  });

  test("stops the write when the tool needs it", async () => {
    expect(await slowly({})).toEqual({ answer: "NetworkUnavailable", state: "not_sent", seen: ["the read ended"] });
  });
});

test("a read before a write that finds the account signed out stops it, also when the tool can do without the read", async () => {
  let sent = 0;
  const signedOut = new ChatError.ChatError({ platform: "invented", op: "getThread", reason: new ChatError.Unauthenticated({}) });
  const connection: Partial<Connection> = { getThread: () => Effect.fail(signedOut), post: ({ id }) => Effect.sync((): WriteOutcome => ((sent += 1), { _tag: "Submitted", request: id })) };
  const tool: BridgeTool = { ...postToRoom, before: { operation: "getThread", input: () => ({ thread: room }), optional: true } };
  const seen = await over(connection, [tool], ({ ask, journal }) => Effect.gen(function* () {
    return { answer: shown(yield* ask("post_to_room", hello)), state: yield* latest(journal) };
  }));
  expect({ ...seen, sent }).toEqual({ answer: "SignedOut", state: "not_sent", sent: 0 });
});

test("a tool may read with the same operation before and after its write", async () => {
  const calls: Array<string> = [];
  const connection: Partial<Connection> = {
    getThread: (thread) => Effect.sync(() => (calls.push("read"), { thread, kind: "channel" as const })),
    post: ({ id }) => Effect.sync((): WriteOutcome => (calls.push("sent"), { _tag: "Submitted", request: id })),
  };
  const look = { operation: "getThread", input: () => ({ thread: room }) };
  const seen = await over(connection, [{ ...postToRoom, before: look, after: look }], ({ ask, journal }) => Effect.gen(function* () {
    return { answer: shown(yield* ask("post_to_room", hello)), state: yield* latest(journal) };
  }));
  expect({ ...seen, calls }).toEqual({ answer: "answer", state: "committed", calls: ["read", "sent", "read"] });
});

test.each([["read_room", { room }], ["post_to_room", hello]] as const)("%s ends as busy while the queue of the account is full, and costs nothing", async (tool, input) => {
  const until = start + 5 * second;
  const seen = await over({}, [readRoom, postToRoom], ({ ask, journal, port }) => Effect.gen(function* () {
    port.fill(account, { until, untilOrigin: "core" });
    const answer = yield* ask(tool, input);
    return { answer: Result.isFailure(answer) && answer.failure, claims: yield* journal.claims, charged: yield* journal.extract(account), given: port.given() };
  }));
  expect<unknown>(seen).toEqual({ answer: { _tag: "DeviceBusy", until: DateTime.makeUnsafe(until), untilOrigin: "core" }, claims: [], charged: [], given: 0 });
});

describe("what a read of the history costs", () => {
  const message = (id: string) => ({ chat: room, id, at: "2026-12-01T10:00:00.000Z", from: "ada", text: `Hello ${id}` });

  test.each([
    ["a page", { messages: [message("m-2"), message("m-1")] }, { rows: [{ id: "m-2" }, { id: "m-1" }], more: "no" }],
    ["messages that come later", { messages: [], later: true }, { rows: [], later: true }],
  ] as const)("%s: one call and no request", async (_, held, value) => {
    const seen = await overChat(undefined, ({ ask, journal, chat }) => Effect.gen(function* () {
      yield* chat.service.play({ _tag: "HistoryHeld", chat: room, ...held });
      const answer = yield* ask("read_room", { room });
      return { value: Result.getOrThrow(answer).value, charged: yield* journal.extract(account), asked: chat.service.count("/older") };
    }));
    expect(seen).toMatchObject({ value, charged: [{ operation: "history", requests: 1, unit: "call", result: "succeeded" }], asked: 1 });
    expect(seen.charged).toHaveLength(1);
    expect(JSON.stringify(seen.value)).not.toContain("request");
  });
});

test("a tool whose operation the bridge declares nowhere is refused at the call, and costs nothing", async () => {
  let reached = 0;
  const run = () => Effect.sync(() => ((reached += 1), {}));
  const undeclared: BridgeTool = { ...listRooms, read: { ...listRooms.read, operation: "list_people" } };
  const seen = await over({ operations: { list_people: { effect: "read", run } } }, [undeclared], ({ ask, journal, port }) => Effect.gen(function* () {
    return { answer: shown(yield* ask("list_rooms", {})), claims: (yield* journal.claims).length, given: port.given() };
  }));
  expect(chatBridge.capabilities.operations.some(({ name }) => name === "list_people")).toBe(false);
  expect({ ...seen, reached }).toEqual({ answer: "RequestDenied", claims: 0, given: 0, reached: 0 });
});

test("a write that the bridge declares and the connection of the account lacks ends as refused", async () => {
  const refused = await over({}, [postToRoom], ({ ask, journal }) => Effect.gen(function* () {
    return { answer: shown(yield* ask("post_to_room", hello)), state: yield* latest(journal) };
  }));
  expect(chatBridge.capabilities.descriptor.capabilities).toContain("post");
  expect(refused).toEqual({ answer: "RequestDenied", state: "rejected" });
});

test("an account that is paused after the gate opened reaches no bridge", async () => {
  let reached = 0;
  let inside = 0;
  const whileOpen: WhileOpen = (work) =>
    Effect.suspend((): ReturnType<typeof whileOpen<Effect.Success<typeof work>, Effect.Error<typeof work>, Effect.Services<typeof work>>> => {
      if (inside > 0) return Effect.fail(new AccountPaused({ account }));
      inside += 1;
      return Effect.ensuring(work, Effect.sync(() => void (inside -= 1)));
    });
  const answer = await over({ operations: { list_rooms: { effect: "read", run: () => Effect.sync(() => ((reached += 1), { rooms: [] })) } } }, [listRooms], ({ ask }) => Effect.map(ask("list_rooms", {}), shown), whileOpen);
  expect({ answer, reached }).toEqual({ answer: "AccountPaused", reached: 0 });
});
