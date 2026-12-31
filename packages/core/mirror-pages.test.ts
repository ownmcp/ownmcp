import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Page } from "@ownmcp.dev/format/evidence";
import { Effect, Layer, Result, Schema } from "effect";
import { Digest } from "effect/crypto";
import { makeDispatcher, type ReadBinding, settingsOf } from "./dispatcher.ts";
import { type Executor, ExecutorLease, fixedLease, type Role } from "./executor.ts";
import type { Journal } from "./journal.ts";
import { fenceOf, scopeFenceOf } from "./mirror-answers.ts";
import { MirrorPages, mirrorScope, type Paged, type PageFill } from "./mirror-pages.ts";
import { layerZones } from "./schedule.ts";
import { always, decoded, fencedBy, fixture, grantedFor, limitsOf, requestOf, session } from "./test/dispatch.ts";
import { budgetOf, runAt, withJournal, writeOf } from "./test/journal-store.ts";
import { makeOrigin, ok } from "./test/origin.ts";
import type { ReadTool } from "./tool.ts";

const listed = Schema.Struct({ items: Schema.Array(Schema.Struct({ id: Schema.String })) });

const list = { name: "conversation_list", description: "Lists conversations.", input: Schema.Struct({}), output: listed, annotations: { readOnlyHint: true } } as const satisfies ReadTool;

const pageOf = (items: Schema.Json): Page => ({
  operation: "conversation.list",
  evidence: { scope: "account", filter: [], order: "listed", identity: "id", covered: ["id"], end: "#/end" },
  binding: { account: session.account, device: "", generation: 0 },
  consumed: undefined,
  issued: undefined,
  filter: {},
  epoch: undefined,
  identities: Array.isArray(items) ? items.map(() => null) : [],
  covered: true,
  end: true,
});

const role: Role<Schema.Json, Paged> = {
  request: requestOf("conversation.list"),
  decode: (reply) => Effect.map(decoded("conversation.list")(reply), (items) => ({ value: { items }, page: pageOf(items) })),
};

const binding: ReadBinding = {
  output: listed,
  operation: "conversation.list",
  origin: fixture,
  class: "read",
  route: "read",
  weight: 1,
  allowance: { invocation: 1, roles: { "conversation.list": 1 } },
  task: { kind: "listPaged", list: role, pages: { entity: "conversation", digest: "d", class: "cache", scope: () => "conversation", rows: () => [] } },
};

const bumped = (journal: Journal) =>
  Effect.gen(function* () {
    const { claim } = yield* Effect.orDie(journal.admit(budgetOf(), writeOf({ invalidates: [fenceOf("conversation", "c9")] })));
    yield* Effect.orDie(journal.handoff(claim.id, Effect.void));
    yield* Effect.orDie(journal.settle(claim.id, { outcome: "committed" }, "succeeded"));
  });

const listing = (items: Schema.Json, during: (journal: Journal) => Effect.Effect<void> = () => Effect.void) =>
  Effect.promise(() => mkdtemp(path.join(tmpdir(), "ownmcp-mirror-pages-"))).pipe(
    Effect.flatMap((directory) =>
      Effect.ensuring(
        withJournal(
          path.join(directory, "dispatch.sqlite"),
          (journal) =>
            Effect.gen(function* () {
              const fills: PageFill[] = [];
              const origin = makeOrigin(() => ok(JSON.stringify(items)));
              const executor: Executor = { ...origin.executor, read: (request) => Effect.andThen(during(journal), origin.executor.read(request)) };
              const dispatcher = yield* makeDispatcher<typeof list>(journal, settingsOf(limitsOf(), always), { conversation_list: binding }, { ...session, authorities: fencedBy(Effect.succeed(grantedFor({ conversation_list: "read" }))) }).pipe(
                Effect.provideService(ExecutorLease, fixedLease(executor)),
                Effect.provideService(MirrorPages, MirrorPages.of({ paged: (_, fill) => Effect.sync(() => void fills.push(fill)) })),
                Effect.provide(Layer.mergeAll(Digest.layerWebCrypto, layerZones)),
              );
              const result = yield* Effect.result(Effect.map(dispatcher.dispatch({ tool: "conversation_list", input: {} }), ({ value }) => value));
              const outcome = Result.isSuccess(result) ? { value: result.success } : { error: result.failure._tag };
              const epoch = yield* Effect.orDie(journal.fenceOf(session.account, scopeFenceOf("conversation")));
              return { outcome, fills, epoch };
            }),
          { generation: "fresh" },
        ),
        Effect.promise(() => rm(directory, { recursive: true, force: true })),
      ),
    ),
  );

describe("the page fill in the dispatcher's read path", () => {
  test("a page that fits the tool output gives one fill with its scope, entity and rows", async () => {
    const { outcome, fills } = await runAt(listing([{ id: "c1" }]));
    expect({ outcome, fills: fills.map(({ entity, scope, rows, page }) => ({ entity, scope, rows, end: page.end })) }).toEqual({
      outcome: { value: { items: [{ id: "c1" }] } },
      fills: [{ entity: "conversation", scope: "conversation", rows: [], end: true }],
    });
  });

  test("a page outside the tool output reaches the caller as today and fills nothing", async () => {
    const { outcome, fills } = await runAt(listing([{ id: 1 }]));
    expect({ outcome, fills: fills.length }).toEqual({ outcome: { value: { items: [{ id: 1 }] } }, fills: 0 });
  });

  test("a page over the row ceiling answers ResultTooLarge and fills nothing", async () => {
    const { outcome, fills } = await runAt(listing(Array.from({ length: 5_001 }, (_, index) => ({ id: `c${index}` }))));
    expect({ outcome, fills: fills.length }).toEqual({ outcome: { error: "ResultTooLarge" }, fills: 0 });
  });

  test("a scope fence raised while the page is in flight leaves the fill at the epoch read before admission", async () => {
    const { fills, epoch } = await runAt(listing([{ id: "c1" }], bumped));
    expect({ filled: fills.map(({ fenceEpoch }) => fenceEpoch), raised: epoch > 0 }).toEqual({ filled: [0], raised: true });
  });
});

describe("the name of a scope", () => {
  test.each([
    ["no filter", undefined, "message"],
    ["an empty filter", {}, "message{}"],
    ["a filter", { thread: "c-1", direction: "in" }, 'message{"direction":"in","thread":"c-1"}'],
    ["the same filter in another order", { direction: "in", thread: "c-1" }, 'message{"direction":"in","thread":"c-1"}'],
  ])("with %s", (_, filter, expected) => {
    expect(mirrorScope("message", filter)).toBe(expected);
  });
});
