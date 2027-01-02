import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { calling } from "@ownmcp.dev/core/call-order";
import type { Journal } from "@ownmcp.dev/core/journal";
import { filled, type Held, type MirrorRule, scopeFenceOf } from "@ownmcp.dev/core/mirror-answers";
import type { PageFill, PageRule } from "@ownmcp.dev/core/mirror-pages";
import { compileRecipe } from "@ownmcp.dev/core/recipe";
import type { Page } from "@ownmcp.dev/format/evidence";
import type { Json } from "@ownmcp.dev/format/source";
import { search } from "@ownmcp.dev/mirror/search";
import { Unicode } from "@ownmcp.dev/mirror/unicode";
import { Cause, Context, Deferred, Effect, Exit, Fiber, Layer, Option, Result, type Scope } from "effect";
import { budgetOf, readOf, writeOf } from "../../../packages/core/test/journal-store.ts";
import { mirrorIn } from "../test/admission-seams.ts";
import { unicode } from "../test/mirror-start.ts";
import { cacheRow, type CommitFailure, type FixtureOptions, fixtureRecipe, lockStore, platformAt, registryOf, seedAccounts, storeRows } from "../test/platform-engine.ts";
import { makeAnswers, sequenceCapacity } from "./answers.ts";
import { makeState } from "../../../fixtures/site/state.ts";
import { mirrorLayout } from "./mirror-layout.ts";
import { DeviceJournal, journalFile } from "./platform.ts";

const directories: Array<string> = [];

afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

const installation = async () => {
  const directory = mkdtempSync(path.join(process.platform === "win32" ? tmpdir() : "/tmp", "ownmcp-answers-"));
  directories.push(directory);
  await seedAccounts(directory);
  return directory;
};

const maxAgeMs = 3_600_000;

const opened = <A, E>(root: string, use: (place: Effect.Success<ReturnType<typeof placed>>) => Effect.Effect<A, E, Scope.Scope | Unicode>, options: FixtureOptions & { readonly atFill?: Effect.Effect<void> } = {}) =>
  Effect.runPromise(Effect.scoped(Effect.flatMap(placed(root, options), use)).pipe(Effect.provideService(Unicode, unicode)));

const placed = (root: string, options: FixtureOptions & { readonly atFill?: Effect.Effect<void> }) =>
  Effect.gen(function* () {
    const context = yield* Layer.build(platformAt(root, options).platform.pipe(Layer.provide(registryOf(["a", "b"]))));
    const mirror = mirrorIn(context);
    if (mirror._tag !== "Started") return yield* Effect.die(new Error(`The mirror is ${mirror._tag}.`));
    const device = Context.get(context, DeviceJournal);
    const journal = yield* device.use(Effect.succeed);
    const { handles } = mirror;
    const { answers, pages, journalOf } = makeAnswers({ handles, journal: device, ...(options.atFill === undefined ? {} : { atFill: options.atFill }) });
    const restarted = () => makeAnswers({ handles, journal: device }).pages;
    const rows = (id: string) =>
      Effect.orDie(handles.borrow("a", ({ sql }) => sql<{ readonly body: string; readonly fence_epoch: number | null; readonly revision: number; readonly text: string | null; readonly conflict: number }>`SELECT body, fence_epoch, revision, text, conflict FROM entity WHERE kind = 'message' AND id = ${id} AND removed_at IS NULL`));
    const tags: Array<Held["_tag"]> = [];
    const fill = (key: string, body: string, readAt: number, end: number, epoch: number, age = maxAgeMs) =>
      answers.update("a", "message", key, (held) => {
        const next = filled({ digest: "d", body, readAt, end, epoch, maxAgeMs: age, scope: "message", text: "", attribution: { author: null } })(held);
        tags.push(next._tag);
        return next;
      });
    const claimed = (keys: ReadonlyArray<string>) => Effect.map(Effect.orDie(journal.admit(budgetOf(), writeOf({ account: "a", identity: crypto.randomUUID(), invalidates: keys.map((key) => `message:${key}`) }))), ({ claim }) => claim.id);
    const epochOf = (key: string) => Effect.orDie(journal.fenceOf("a", `message:${key}`));
    return { handles, device, journal, answers, pages, restarted, journalOf, writes: journalOf(journal), rows, fill, tags, claimed, epochOf };
  });

const committed = (journal: Pick<Journal, "settle">, claim: string) => Effect.orDie(journal.settle(claim, { outcome: "committed" }, "succeeded"));

const suspended = Effect.gen(function* () {
  for (let turn = 0; turn < 100; turn++) yield* Effect.yieldNow;
  yield* Effect.sleep("50 millis");
});

const held = () => {
  let reached = 0;
  const release = Deferred.makeUnsafe<void>();
  const hook = Effect.andThen(
    Effect.sync(() => {
      reached++;
    }),
    Deferred.await(release),
  );
  const waitFor = (count: number) =>
    Effect.gen(function* () {
      while (reached < count) yield* Effect.sleep("5 millis");
    });
  return { hook, waitFor, release: Deferred.succeed(release, undefined) };
};

const failureOf = (exit: Exit.Exit<unknown, unknown>) => (Exit.isFailure(exit) ? Cause.squash(exit.cause) : undefined);

const commitSwitch = (root: string) => {
  let armed: CommitFailure | undefined;
  let fired = false;
  let selects = 0;
  const options: FixtureOptions = {
    commit: (file) => {
      if (file !== journalFile(root) || armed === undefined) return undefined;
      const failure = armed;
      armed = undefined;
      fired = true;
      return failure;
    },
    executed: (file, statement) => {
      if (fired && file === journalFile(root) && statement.trimStart().startsWith("SELECT")) selects++;
    },
  };
  return {
    options,
    arm: (failure: CommitFailure) =>
      Effect.sync(() => {
        armed = failure;
      }),
    selects: () => selects,
  };
};

describe("answers", () => {
  test("N1 a fill stores its epoch, revision and empty text, and a zero-age fill stores nothing", async () => {
    const root = await installation();
    const base = Date.now();
    const seen = await opened(root, ({ answers, rows, fill, handles }) =>
      Effect.gen(function* () {
        yield* fill("k", "X", base, base + 5, 0);
        const postings = Effect.orDie(handles.borrow("a", ({ sql }) => sql<{ readonly count: number }>`SELECT (SELECT count(*) FROM search_text_a) + (SELECT count(*) FROM search_text_b) AS count`));
        const before = yield* postings;
        yield* fill("z", "Z", base, base + 5, 0, 0);
        return {
          stored: yield* rows("k"),
          got: Option.getOrUndefined(yield* answers.get("a", "message", "k")),
          zero: (yield* rows("z")).length,
          postings: (yield* postings)[0]?.count === before[0]?.count,
        };
      }),
    );
    expect(seen).toEqual({
      stored: [{ body: JSON.stringify("X"), fence_epoch: 0, revision: base, text: "", conflict: 0 }],
      got: { digest: "d", body: "X", readAt: base, epoch: 0 },
      zero: 0,
      postings: true,
    });
  });

  test("an equal body that another rule reads at the same time after a restart is stored with the digest of that rule", async () => {
    const root = await installation();
    const readAt = Date.now();
    const filledAs = (digest: string) =>
      opened(root, ({ answers }) =>
        Effect.andThen(
          answers.update("a", "message", "k", filled({ digest, body: "X", readAt, end: readAt, epoch: 0, maxAgeMs, scope: "message", text: "", attribution: { author: null } })),
          Effect.map(answers.get("a", "message", "k"), (answer) => Option.getOrUndefined(answer)?.digest),
        ),
      );
    expect([await filledAs("first"), await filledAs("second")]).toEqual(["first", "second"]);
  });

  test("N2 two overlapping fills of one epoch are withheld until a later fill", async () => {
    const root = await installation();
    const base = Date.now();
    const seen = await opened(root, ({ answers, rows, fill, tags }) =>
      Effect.gen(function* () {
        yield* fill("k", "X", base + 10, base + 20, 0);
        yield* fill("k", "Y", base + 15, base + 25, 0);
        const overlapped = { tag: tags.at(-1), rows: (yield* rows("k")).length, got: Option.isSome(yield* answers.get("a", "message", "k")) };
        yield* fill("k", "Z", base + 30, base + 40, 0);
        return { overlapped, later: (yield* rows("k")).map((one) => one.body) };
      }),
    );
    expect(seen).toEqual({ overlapped: { tag: "Withheld", rows: 0, got: false }, later: [JSON.stringify("Z")] });
  });

  test("N13 a fill interrupted while its put commits keeps its Held entry", async () => {
    const root = await installation();
    const base = Date.now();
    const store = mirrorLayout(root).fileOf("a", "g1");
    let target: Fiber.Fiber<void> | undefined;
    const options: FixtureOptions = {
      executed: (file, statement) => {
        if (file !== store || statement !== "COMMIT" || target === undefined) return;
        const interrupted = target;
        target = undefined;
        Effect.runFork(Fiber.interrupt(interrupted));
      },
    };
    const seen = await opened(
      root,
      ({ answers, rows, fill, tags }) =>
        Effect.gen(function* () {
          const filling = yield* Effect.forkChild(fill("k", "A", base + 10, base + 20, 0), { startImmediately: false });
          target = filling;
          const exit = yield* Fiber.await(filling);
          yield* Effect.sleep("50 millis");
          const committed = Option.map(yield* answers.get("a", "message", "k"), (answer) => answer.body);
          yield* fill("k", "B", base + 15, base + 25, 0);
          return { interrupted: Exit.isFailure(exit) && Cause.hasInterrupts(exit.cause), committed, tag: tags.at(-1), rows: (yield* rows("k")).length, got: Option.isSome(yield* answers.get("a", "message", "k")) };
        }),
      options,
    );
    expect(seen).toEqual({ interrupted: true, committed: Option.some("A"), tag: "Withheld", rows: 0, got: false });
  });

  test("N14 a newer fill whose put fails leaves the older row unread", async () => {
    const root = await installation();
    const base = Date.now();
    const seen = await opened(root, ({ answers, handles, rows, fill }) =>
      Effect.gen(function* () {
        yield* fill("k", "A", base + 10, base + 20, 0);
        yield* Effect.orDie(handles.borrow("a", ({ sql }) => sql.unsafe("PRAGMA max_page_count = 1")));
        const ceiling = yield* Effect.orDie(handles.borrow("a", ({ sql }) => sql.unsafe<{ readonly max_page_count: number }>("PRAGMA max_page_count")));
        yield* fill("k", "x".repeat(128 * 1024), base + 30, base + 40, 0);
        return {
          ceiling: (ceiling[0]?.max_page_count ?? 0) > 1,
          stored: (yield* rows("k")).map((one) => one.body),
          got: Option.isSome(yield* answers.get("a", "message", "k")),
        };
      }),
    );
    expect(seen).toEqual({ ceiling: true, stored: [JSON.stringify("A")], got: false });
  });

  test("N15 a withheld answer whose deletion fails behind a lock stays unread", async () => {
    const root = await installation();
    const base = Date.now();
    const seen = await opened(root, ({ answers, rows, fill, tags }) =>
      Effect.gen(function* () {
        yield* fill("k", "A", base + 10, base + 20, 0);
        const release = lockStore(root, "a");
        let during: { readonly tag: string | undefined; readonly stored: number; readonly got: boolean };
        try {
          yield* fill("k", "B", base + 15, base + 25, 0);
          during = { tag: tags.at(-1), stored: (yield* rows("k")).length, got: Option.isSome(yield* answers.get("a", "message", "k")) };
        } finally {
          release();
        }
        return { during, after: Option.isSome(yield* answers.get("a", "message", "k")) };
      }),
    );
    expect(seen).toEqual({ during: { tag: "Withheld", stored: 1, got: false }, after: false });
  });

  test("N3 a later fill of one epoch replaces the row without a conflict", async () => {
    const root = await installation();
    const base = Date.now();
    const seen = await opened(root, ({ rows, fill }) =>
      Effect.gen(function* () {
        yield* fill("k", "X", base + 10, base + 20, 0);
        yield* fill("k", "Y", base + 30, base + 40, 0);
        return (yield* rows("k")).map(({ body, conflict }) => ({ body, conflict }));
      }),
    );
    expect(seen).toEqual([{ body: JSON.stringify("Y"), conflict: 0 }]);
  });

  test("N4 inside send the row is gone, the epoch moved and a fill returns without storing", async () => {
    const root = await installation();
    const base = Date.now();
    const seen = await opened(root, ({ journal, writes, rows, fill, claimed, epochOf }) =>
      Effect.gen(function* () {
        yield* fill("k", "X", base, base + 5, 0);
        const claim = yield* claimed(["k"]);
        const inside = yield* Effect.orDie(
          writes.handoff(
            claim,
            Effect.gen(function* () {
              const row = (yield* rows("k")).length;
              const epoch = yield* epochOf("k");
              const update = yield* Effect.exit(Effect.timeout(fill("k", "Y", base + 10, base + 15, 0), "1500 millis"));
              return { row, epoch, returned: Exit.isSuccess(update), stored: (yield* rows("k")).length };
            }),
          ),
        );
        yield* committed(journal, claim);
        const epoch = yield* epochOf("k");
        yield* fill("k", "Z", base + 20, base + 25, epoch);
        return { inside, epoch, after: (yield* rows("k")).map((one) => one.body) };
      }),
    );
    expect(seen).toEqual({ inside: { row: 0, epoch: 1, returned: true, stored: 0 }, epoch: 2, after: [JSON.stringify("Z")] });
  });

  test.each([
    ["that withdraws answers", ["k"]],
    ["that withdraws none", []],
  ])("a handoff %s records its browser, its tool and its occurrence", async (_, keys) => {
    const root = await installation();
    const seen = await opened(root, ({ journal, writes, claimed }) =>
      Effect.gen(function* () {
        const claim = yield* claimed(keys);
        yield* Effect.orDie(writes.handoff(claim, Effect.void, { executor: "companion", tool: "send_message", occurrence: { source: "timer", place: "1" } }));
        const found = Option.getOrUndefined(yield* Effect.orDie(journal.attemptInScope(writeOf().scope, claim)));
        return { executor: found?.executor, tool: found?.tool, occurrences: (yield* Effect.orDie(journal.occurrences)).length };
      }),
    );
    expect(seen).toEqual({ executor: "companion", tool: "send_message", occurrences: 1 });
  });

  test("N5 a fill that read the epoch before a committed marker stores nothing", async () => {
    const root = await installation();
    const base = Date.now();
    const seen = await opened(root, ({ writes, rows, fill, claimed }) =>
      Effect.gen(function* () {
        const claim = yield* claimed(["k"]);
        yield* Effect.orDie(writes.handoff(claim, Effect.void));
        yield* fill("k", "X", base, base + 5, 0);
        return (yield* rows("k")).length;
      }),
    );
    expect(seen).toBe(0);
  });

  test("N6 a handoff waits for a fill that holds the permit, then withdraws its row", async () => {
    const root = await installation();
    const base = Date.now();
    const gate = held();
    const seen = await opened(
      root,
      ({ writes, rows, fill, claimed, epochOf }) =>
        Effect.gen(function* () {
          const claim = yield* claimed(["k"]);
          const filling = yield* Effect.forkChild(fill("k", "X", base, base + 5, 0));
          yield* gate.waitFor(1);
          const writing = yield* Effect.forkChild(Effect.orDie(writes.handoff(claim, Effect.void)));
          yield* suspended;
          yield* gate.release;
          yield* Fiber.join(filling);
          yield* Fiber.join(writing);
          return { rows: (yield* rows("k")).length, epoch: yield* epochOf("k") };
        }),
      { atFill: gate.hook },
    );
    expect(seen).toEqual({ rows: 0, epoch: 1 });
  });

  test.each([["stored answers", ["k"]], ["no stored answer", []]] as const)("holds a second equal send that makes %s stale", async (_name, keys) => {
    const exit = await opened(await installation(), ({ writes, claimed }) =>
      Effect.gen(function* () {
        const sent = (claim: string) => calling((call) => writes.handoff(claim, Effect.void, { rules: { content: { call, key: "equal", unique: {} } } }));
        yield* Effect.orDie(sent(yield* claimed(keys)));
        return yield* Effect.exit(sent(yield* claimed(keys)));
      }),
    );
    expect(Exit.isFailure(exit) && Cause.squash(exit.cause)).toMatchObject({ _tag: "AttemptHeld" });
  });

  test("N7 a handoff that dies before its marker keeps the claim, counters and epoch, and recovery resumes it", async () => {
    const root = await installation();
    const base = Date.now();
    const before = await opened(root, ({ journal, journalOf, handles, rows, fill, claimed, epochOf }) =>
      Effect.gen(function* () {
        yield* Effect.orDie(handles.borrow("a", ({ mirror }) => Effect.andThen(mirror.put({ ...cacheRow("L", "log row", 0), retention: { class: "log" } }), mirror.remove("message", "T", "message", 5))));
        yield* fill("k", "X", base, base + 5, 0);
        const claim = yield* claimed(["k"]);
        const debits = Effect.orDie(journal.balances("a", budgetOf(), { class: "message", route: "send" }, base));
        const counters = yield* debits;
        const broken: Journal = { ...journal, handoff: () => Effect.die(new Error("The journal stopped before the marker.")) };
        const exit = yield* Effect.exit(journalOf(broken).handoff(claim, Effect.void));
        const others = yield* Effect.orDie(handles.borrow("a", ({ sql }) => sql<{ readonly id: string; readonly removed: number }>`SELECT id, removed_at IS NOT NULL AS removed FROM entity WHERE id IN ('L', 'T') ORDER BY id`));
        return {
          claim,
          died: Exit.isFailure(exit) && Cause.hasDies(exit.cause),
          rows: (yield* rows("k")).length,
          state: yield* Effect.orDie(journal.stateOf(claim)),
          counters: { before: counters.day.spent, after: (yield* debits).day.spent, unchanged: JSON.stringify(yield* debits) === JSON.stringify(counters) },
          epoch: yield* epochOf("k"),
          others,
        };
      }),
    );
    expect({ ...before, claim: undefined }).toEqual({
      claim: undefined,
      died: true,
      rows: 0,
      state: "claimed",
      counters: { before: 1, after: 1, unchanged: true },
      epoch: 0,
      others: [
        { id: "L", removed: 0 },
        { id: "T", removed: 1 },
      ],
    });
    const after = await opened(root, ({ journal, answers, fill }) =>
      Effect.gen(function* () {
        const { eligible } = yield* Effect.orDie(journal.recover);
        const miss = Option.isNone(yield* answers.get("a", "message", "k"));
        yield* fill("k", "Y", base + 10, base + 15, 0);
        return { eligible, miss, got: Option.map(yield* answers.get("a", "message", "k"), (answer) => answer.body) };
      }),
    );
    expect(after).toEqual({ eligible: [before.claim], miss: true, got: Option.some("Y") });
  });

  test("N8 a send that dies after the marker leaves the claim unknown, and the restart deletes a planted row", async () => {
    const root = await installation();
    await opened(root, ({ writes, handles, claimed }) =>
      Effect.gen(function* () {
        const claim = yield* claimed(["k"]);
        yield* Effect.exit(writes.handoff(claim, Effect.die(new Error("The send died."))));
        yield* Effect.orDie(handles.borrow("a", ({ mirror }) => mirror.put({ ...cacheRow("k", "planted zebra", 0), text: "planted zebra" })));
      }),
    );
    const seen = await opened(root, ({ journal, handles, epochOf }) =>
      Effect.gen(function* () {
        const separate = {
          rows: storeRows(root, "a", "SELECT count(*) FROM entity WHERE id = 'k'")[0]?.[0],
          postings: storeRows(root, "a", "SELECT (SELECT count(*) FROM search_text_a WHERE text LIKE '%planted%') + (SELECT count(*) FROM search_text_b WHERE text LIKE '%planted%')")[0]?.[0],
        };
        const claim = (yield* Effect.orDie(journal.claims))[0]?.id ?? "";
        const page = yield* Effect.orDie(handles.borrow("a", ({ mirror }) => search({ query: "planted", accounts: [{ account: "a", scopes: ["message"], mirror }] })));
        return { separate, outcome: (yield* Effect.orDie(journal.find(claim)))?.outcome, epoch: yield* epochOf("k"), hits: page.hits.length };
      }),
    );
    expect(seen).toEqual({ separate: { rows: 0, postings: 0 }, outcome: "maybe_committed", epoch: 2, hits: 0 });
  });

  test("N9 two writes over the same keys in opposite order settle while fills hold both keys", async () => {
    const root = await installation();
    const base = Date.now();
    const gate = held();
    const seen = await opened(
      root,
      ({ journal, writes, fill, claimed }) =>
        Effect.gen(function* () {
          const first = yield* claimed(["k1", "k2"]);
          const second = yield* claimed(["k2", "k1"]);
          const fills = yield* Effect.forkChild(Effect.all([fill("k1", "X", base, base + 5, 0), fill("k2", "Y", base, base + 5, 0)], { concurrency: 2 }));
          yield* gate.waitFor(2);
          const writing = yield* Effect.forkChild(
            Effect.all(
              [first, second].map((claim) => Effect.andThen(Effect.orDie(writes.handoff(claim, Effect.void)), Effect.orDie(writes.settle(claim, { outcome: "committed" }, "succeeded")))),
              { concurrency: 2 },
            ),
          );
          yield* suspended;
          yield* gate.release;
          yield* Fiber.join(fills);
          yield* Effect.timeout(Fiber.join(writing), "10 seconds");
          return yield* Effect.forEach([first, second], (claim) => Effect.orDie(journal.stateOf(claim)));
        }),
      { atFill: gate.hook },
    );
    expect(seen).toEqual(["settled", "settled"]);
  });

  test("N10 a resolving settlement waits for a fill that holds the permit, then withdraws its row", async () => {
    const root = await installation();
    const base = Date.now();
    const gate = held();
    const seen = await opened(
      root,
      ({ writes, rows, fill, claimed, epochOf }) =>
        Effect.gen(function* () {
          const claim = yield* claimed(["k"]);
          yield* Effect.orDie(writes.handoff(claim, Effect.void));
          yield* Effect.orDie(writes.settle(claim, { outcome: "maybe_committed" }, "outcomeUnknown"));
          const filling = yield* Effect.forkChild(fill("k", "X", base, base + 5, 2));
          yield* gate.waitFor(1);
          const resolving = yield* Effect.forkChild(committed(writes, claim));
          yield* suspended;
          const during = yield* epochOf("k");
          yield* gate.release;
          yield* Fiber.join(filling);
          yield* Fiber.join(resolving);
          return { during, after: yield* epochOf("k"), rows: (yield* rows("k")).length };
        }),
      { atFill: gate.hook },
    );
    expect(seen).toEqual({ during: 2, after: 3, rows: 0 });
  });

  for (const [label, failure, state, epoch] of [
    ["N11a a marker that fails before its COMMIT is read back as claimed", "before", "claimed", 0],
    ["N11b a marker whose COMMIT ran and then failed is read back as dispatched", "after", "dispatched", 1],
  ] as const)
    test(label, async () => {
      const root = await installation();
      const base = Date.now();
      const control = commitSwitch(root);
      const seen = await opened(
        root,
        ({ writes, rows, fill, claimed, epochOf }) =>
          Effect.gen(function* () {
            yield* fill("k", "X", base, base + 5, 0);
            const claim = yield* claimed(["k"]);
            let sends = 0;
            yield* control.arm(failure);
            const exit = yield* Effect.exit(
              writes.handoff(
                claim,
                Effect.sync(() => {
                  sends++;
                }),
              ),
            );
            return { failure: failureOf(exit), sends, selects: control.selects() > 0, epoch: yield* epochOf("k"), rows: (yield* rows("k")).length };
          }),
        control.options,
      );
      expect(seen).toMatchObject({ failure: { _tag: "NotDispatchable", state }, sends: 0, selects: true, epoch, rows: 0 });
    });

  test("N11c a read claim whose marker fails before its COMMIT fails with the SQL error", async () => {
    const root = await installation();
    const control = commitSwitch(root);
    const seen = await opened(
      root,
      ({ journal, writes }) =>
        Effect.gen(function* () {
          const { claim } = yield* Effect.orDie(journal.admit(budgetOf(), readOf({ account: "a" })));
          let sends = 0;
          yield* control.arm("before");
          const exit = yield* Effect.exit(
            writes.handoff(
              claim.id,
              Effect.sync(() => {
                sends++;
              }),
            ),
          );
          const failure = failureOf(exit);
          return { tag: typeof failure === "object" && failure !== null && "_tag" in failure ? failure._tag : undefined, sends };
        }),
      control.options,
    );
    expect(seen).toEqual({ tag: "SqlError", sends: 0 });
  });

  for (const earlier of [10, 9])
    test(`N12 a rolled-back marker keeps the earlier fill, so an overlapping fill from ${earlier} is withheld`, async () => {
      const root = await installation();
      const base = Date.now();
      const control = commitSwitch(root);
      const seen = await opened(
        root,
        ({ journal, writes, answers, rows, fill, tags, claimed, epochOf }) =>
          Effect.gen(function* () {
            yield* fill("k", "X", base + 10, base + 20, 0);
            const claim = yield* claimed(["k"]);
            yield* control.arm("before");
            yield* Effect.exit(writes.handoff(claim, Effect.void));
            const rolledBack = { rows: (yield* rows("k")).length, state: yield* Effect.orDie(journal.stateOf(claim)), epoch: yield* epochOf("k") };
            yield* Effect.orDie(journal.release(claim, "outcomeUnknown"));
            yield* fill("k", "Y", base + earlier, base + 30, 0);
            const overlapped = { tag: tags.at(-1), rows: (yield* rows("k")).length, got: Option.isSome(yield* answers.get("a", "message", "k")) };
            yield* fill("k", "Z", base + 40, base + 50, 0);
            return { rolledBack, overlapped, later: (yield* rows("k")).map((one) => one.body) };
          }),
        control.options,
      );
      expect(seen).toEqual({ rolledBack: { rows: 0, state: "claimed", epoch: 0 }, overlapped: { tag: "Withheld", rows: 0, got: false }, later: [JSON.stringify("Z")] });
    });
});

describe("coverage epochs", () => {
  test("C2 a restart after a write to a covered scope's entity removes that coverage row and keeps the others", async () => {
    const root = await installation();
    const covered = () => storeRows(root, "a", "SELECT scope FROM coverage ORDER BY scope").map(([scope]) => scope);
    const before = await opened(root, ({ journal, writes, handles, claimed }) =>
      Effect.gen(function* () {
        const epochOf = (entity: string) => Effect.orDie(journal.fenceOf("a", scopeFenceOf(entity)));
        const message = yield* epochOf("message");
        const conversation = yield* epochOf("conversation");
        yield* Effect.orDie(handles.borrow("a", ({ mirror }) => Effect.andThen(mirror.verified({ scope: "message", entity: "message", start: 0, end: 10, fenceEpoch: message, kind: "searchable", members: [] }), mirror.verified({ scope: "conversation", entity: "conversation", start: 0, end: 10, fenceEpoch: conversation, kind: "searchable", members: [] }))));
        const claim = yield* claimed(["k"]);
        yield* Effect.orDie(writes.handoff(claim, Effect.void));
        yield* committed(journal, claim);
        return covered();
      }),
    );
    const after = await opened(root, () => Effect.sync(covered));
    expect({ before, after }).toEqual({ before: ["conversation", "message"], after: ["conversation"] });
  });
});

const conversationRule = (): MirrorRule => {
  const { bindings } = Result.getOrThrow(compileRecipe(fixtureRecipe, { account: "a", device: "", generation: 0, subject: "a" }));
  const binding = bindings["get_conversation"];
  if (binding === undefined || !("mirror" in binding) || binding.mirror === undefined) throw new Error("The fixture recipe compiles no mirror rule for get_conversation.");
  return binding.mirror;
};

const conversation = {
  id: "c-4",
  title: "Max and Ada",
  legacyId: "old-4",
  messages: [{ id: "c-4-m1", text: "Hello", sentAt: "2026-01-01T10:01:00.000Z", author: { id: "p-1", name: "Max" }, direction: "in" }],
};

const storedConversation = (root: string, queries: ReadonlyArray<string>) =>
  opened(root, ({ answers, handles }) =>
    Effect.gen(function* () {
      const rule = conversationRule();
      const now = Date.now();
      yield* answers.update("a", rule.entity, rule.key({ id: "c-4" }), filled({ digest: rule.digest, body: conversation, readAt: now, end: now, epoch: 0, maxAgeMs: rule.maxAgeMs, scope: rule.scope, text: rule.text(conversation), attribution: rule.attribution(conversation) }));
      const found = (query: string) => Effect.map(Effect.orDie(handles.borrow("a", ({ mirror }) => search({ query, accounts: [{ account: "a", scopes: [rule.scope], mirror }] }))), ({ hits }) => hits.map(({ kind, id }) => `${kind}/${id}`));
      return { scope: rule.scope, hits: Object.fromEntries(yield* Effect.forEach(queries, (query) => Effect.map(found(query), (hits) => [query, hits] as const))) };
    }),
  );

describe("the stored observation of a recipe read", () => {
  test("B6 the stored row carries the scope of its rule, and a search over that scope finds it", async () => {
    const root = await installation();
    const seen = await storedConversation(root, ["Ada"]);
    expect({ ...seen, stored: storeRows(root, "a", "SELECT scope FROM entity WHERE kind = 'conversation'") }).toEqual({ scope: "conversation", hits: { Ada: ["conversation/c-4"] }, stored: [["conversation"]] });
  });

  test("a row stored with empty text is found by no word of its body, and a fill with declared text makes it findable by its title", async () => {
    const root = await installation();
    const seen = await opened(root, ({ answers, handles }) =>
      Effect.gen(function* () {
        const rule = conversationRule();
        const found = (query: string) => Effect.map(Effect.orDie(handles.borrow("a", ({ mirror }) => search({ query, accounts: [{ account: "a", scopes: [rule.scope], mirror }] }))), ({ hits }) => hits.map(({ kind, id }) => `${kind}/${id}`));
        const earlier = { id: "c-5", title: "Quiet", legacyId: "zq-zebra", messages: [] };
        yield* Effect.orDie(handles.borrow("a", ({ mirror }) => mirror.put({ ...cacheRow("c-5", JSON.stringify(earlier), 0, rule.entity), text: "" })));
        const before = { zq: yield* found("zq"), zebra: yield* found("zebra") };
        const later = { ...earlier, title: "Walrus notes" };
        const now = Date.now();
        yield* answers.update("a", rule.entity, rule.key({ id: "c-5" }), filled({ digest: rule.digest, body: later, readAt: now, end: now, epoch: 0, maxAgeMs: rule.maxAgeMs, scope: rule.scope, text: rule.text(later), attribution: rule.attribution(later) }));
        return { before, after: yield* found("Walrus") };
      }),
    );
    expect(seen).toEqual({ before: { zq: [], zebra: [] }, after: ["conversation/c-5"] });
  });

  test("B1 a query of two characters matches the declared title alone, so the legacy id in the body finds nothing", async () => {
    const root = await installation();
    const seen = await storedConversation(root, ["ol", "Ad"]);
    expect(seen.hits).toEqual({ ol: [], Ad: ["conversation/c-4"] });
  });

  test("B1 a query of three or more characters matches the declared title alone, so a name or legacy id in the body adds no hit", async () => {
    const root = await installation();
    const seen = await storedConversation(root, ["old-4", "Ada", "Max"]);
    expect(seen.hits).toEqual({ "old-4": [], Ada: ["conversation/c-4"], Max: ["conversation/c-4"] });
  });
});

const evidenceOf = (operation: string) => {
  const evidence = fixtureRecipe.operations.get(operation)?.declaration.evidence;
  if (evidence === undefined) throw new Error(`The fixture recipe declares no evidence on ${operation}.`);
  return evidence;
};

const pageRuleOf = (tool: string): PageRule => {
  const binding = Result.getOrThrow(compileRecipe(fixtureRecipe, { account: "a", device: "", generation: 0, subject: "a" })).bindings[tool];
  if (binding === undefined || binding.task.kind !== "listPaged" || binding.task.pages === undefined) throw new Error(`The fixture recipe compiles no page rule for ${tool}.`);
  return binding.task.pages;
};

type Listed = { readonly consumed?: string; readonly issued?: string; readonly identities: ReadonlyArray<string>; readonly end: boolean };

const conversationFill = ({ consumed, issued, identities, end }: Listed, readAt: number, fenceEpoch: number): PageFill => {
  const page: Page = { operation: "listConversations", evidence: evidenceOf("listConversations"), binding: { account: "a", device: "d", generation: 0 }, consumed, issued, filter: {}, epoch: 1, identities, covered: true, end };
  return { page, entity: "conversation", digest: "d", class: "cache", scope: "conversation", rows: [], readAt, fenceEpoch };
};

const seededMessages = (conversation: string) => Effect.runSync(Effect.flatMap(makeState, (state) => state.messages("a", conversation)));

const messageFill = (conversation: string, readAt: number, fenceEpoch: number): PageFill => {
  const rule = pageRuleOf("list_messages");
  const messages = seededMessages(conversation);
  const items: Json = JSON.parse(JSON.stringify(messages));
  const filter = { conversation };
  const page: Page = {
    operation: "listMessages",
    evidence: evidenceOf("listMessages"),
    binding: { account: "a", device: "d", generation: 0 },
    consumed: undefined,
    issued: undefined,
    filter,
    epoch: undefined,
    identities: messages.map(({ id }) => id),
    covered: true,
    end: true,
  };
  return { page, entity: rule.entity, digest: rule.digest, class: rule.class, scope: rule.scope(filter), rows: rule.rows({ items }), readAt, fenceEpoch };
};

const coverageOf = (root: string) => storeRows(root, "a", "SELECT scope, kind FROM coverage ORDER BY rowid");

const thread = (conversation: string) => `message${JSON.stringify({ conversation })}`;

describe("list coverage and log rows", () => {
  const first: Listed = { issued: "next-15", identities: Array.from({ length: 15 }, (_, at) => `c-${at + 1}`), end: false };
  const last: Listed = { consumed: "next-15", identities: ["c-16"], end: true };

  test("B4 a restarted adapter answers the second page with no coverage row, and the adapter that issued the first page records one", async () => {
    const root = await installation();
    const seen = await opened(root, ({ pages, restarted, journal }) =>
      Effect.gen(function* () {
        const epoch = yield* Effect.orDie(journal.fenceOf("a", scopeFenceOf("conversation")));
        const now = Date.now();
        yield* pages.paged("a", conversationFill(first, now, epoch));
        yield* restarted().paged("a", conversationFill(last, now + 1, epoch));
        const afterRestart = coverageOf(root);
        yield* pages.paged("a", conversationFill(last, now + 1, epoch));
        return { afterRestart, issuer: coverageOf(root) };
      }),
    );
    expect(seen).toEqual({ afterRestart: [], issuer: [["conversation", "membership"]] });
  });

  test(`an adapter keeps at most ${sequenceCapacity} open passes per account, so the oldest pass closes with no coverage row and the newest closes with one`, async () => {
    const root = await installation();
    const seen = await opened(root, ({ pages, journal }) =>
      Effect.gen(function* () {
        const epoch = yield* Effect.orDie(journal.fenceOf("a", scopeFenceOf("conversation")));
        const now = Date.now();
        for (let at = 0; at <= sequenceCapacity; at++) yield* pages.paged("a", conversationFill({ ...first, issued: `next-${at}` }, now, epoch));
        yield* pages.paged("a", conversationFill({ ...last, consumed: "next-0" }, now + 1, epoch));
        const oldest = coverageOf(root).length;
        yield* pages.paged("a", conversationFill({ ...last, consumed: `next-${sequenceCapacity}` }, now + 1, epoch));
        return { oldest, newest: coverageOf(root).length };
      }),
    );
    expect(seen).toEqual({ oldest: 0, newest: 1 });
  });

  test("a page whose scope fence rose during the request stores no message row and no range", async () => {
    const root = await installation();
    const seen = await opened(root, ({ pages, journal, writes, claimed }) =>
      Effect.gen(function* () {
        const before = yield* Effect.orDie(journal.fenceOf("a", scopeFenceOf("message")));
        const claim = yield* claimed(["c-1-m9"]);
        yield* Effect.orDie(writes.handoff(claim, Effect.void));
        yield* committed(journal, claim);
        yield* pages.paged("a", messageFill("c-1", Date.now(), before));
        return {
          raised: (yield* Effect.orDie(journal.fenceOf("a", scopeFenceOf("message")))) > before,
          rows: storeRows(root, "a", `SELECT id FROM entity WHERE scope = '${thread("c-1")}'`),
          coverage: coverageOf(root),
        };
      }),
    );
    expect(seen).toEqual({ raised: true, rows: [], coverage: [] });
  });

  test("a write committed after the first row of a page stores that row alone and no range", async () => {
    const root = await installation();
    const seen = await opened(root, ({ device, handles, journal, writes, claimed }) =>
      Effect.gen(function* () {
        const epoch = yield* Effect.orDie(journal.fenceOf("a", scopeFenceOf("message")));
        let puts = 0;
        const written: Pick<typeof handles, "borrow"> = {
          borrow: (account, use) =>
            handles.borrow(account, (held) =>
              use({
                ...held,
                mirror: {
                  ...held.mirror,
                  put: (row) =>
                    Effect.tap(held.mirror.put(row), () =>
                      Effect.gen(function* () {
                        puts += 1;
                        if (puts !== 1) return;
                        const claim = yield* claimed(["c-1-m2"]);
                        yield* Effect.orDie(writes.handoff(claim, Effect.void));
                        yield* committed(journal, claim);
                      }),
                    ),
                },
              }),
            ),
        };
        yield* makeAnswers({ handles: written, journal: device }).pages.paged("a", messageFill("c-1", Date.now(), epoch));
        return { rows: storeRows(root, "a", `SELECT id, fence_epoch FROM entity WHERE scope = '${thread("c-1")}' ORDER BY id`), coverage: coverageOf(root) };
      }),
    );
    expect(seen).toEqual({ rows: [["c-1-m1", 0]], coverage: [] });
  });

  for (const kind of ["put", "membership", "searchable"] as const) {
    test(`a fill that waits for the mirror while a write raises its scope fence adds nothing at its ${kind}`, async () => {
      const root = await installation();
      const seen = await opened(root, ({ device, handles, journal, writes }) =>
        Effect.gen(function* () {
          const entity = kind === "membership" ? "conversation" : "message";
          const epoch = yield* Effect.orDie(journal.fenceOf("a", scopeFenceOf(entity)));
          const readAt = Date.now();
          const fill = kind === "membership" ? conversationFill({ identities: ["c-1"], end: true }, readAt, epoch) : messageFill("c-1", readAt, epoch);
          const held = kind === "searchable" ? fill.rows.length + 1 : 1;
          const reached = yield* Deferred.make<void>();
          const go = yield* Deferred.make<void>();
          let borrows = 0;
          const waiting: Pick<typeof handles, "borrow"> = {
            borrow: (account, use) => Effect.suspend(() => (++borrows === held ? Effect.andThen(Deferred.succeed(reached, undefined), Effect.andThen(Deferred.await(go), handles.borrow(account, use))) : handles.borrow(account, use))),
          };
          const page = yield* Effect.forkChild(makeAnswers({ handles: waiting, journal: device }).pages.paged("a", fill));
          yield* Deferred.await(reached);
          const { claim } = yield* Effect.orDie(journal.admit(budgetOf(), writeOf({ account: "a", identity: crypto.randomUUID(), invalidates: ["conversation:c-1", "message:c-1"] })));
          yield* Effect.orDie(writes.handoff(claim.id, Effect.void));
          yield* committed(journal, claim.id);
          const state = () => ({ rows: storeRows(root, "a", "SELECT id, fence_epoch FROM entity ORDER BY id"), ranges: storeRows(root, "a", "SELECT kind, fence_epoch FROM coverage") });
          const before = state();
          yield* Deferred.succeed(go, undefined);
          yield* Fiber.join(page);
          return { raised: (yield* Effect.orDie(journal.fenceOf("a", scopeFenceOf(entity)))) > epoch, before, after: state() };
        }),
      );
      expect(seen).toEqual({ raised: true, before: seen.before, after: seen.before });
    });
  }

  test("a write inside its admission transaction and a page fill holding the mirror of the same account both end within 5 s", async () => {
    const root = await installation();
    const seen = await opened(root, ({ device, handles, journal, writes }) =>
      Effect.gen(function* () {
        const epoch = yield* Effect.orDie(journal.fenceOf("a", scopeFenceOf("message")));
        const inJournal = yield* Deferred.make<void>();
        const inMirror = yield* Deferred.make<void>();
        const pages = makeAnswers({ handles, journal: { use: (work) => Effect.andThen(Deferred.succeed(inMirror, undefined), Effect.andThen(Deferred.await(inJournal), device.use(work))) } }).pages;
        const write = yield* Effect.forkChild(
          Effect.orDie(writes.admit(budgetOf(), writeOf({ account: "a", identity: crypto.randomUUID(), invalidates: ["message:c-1-m9"] }), () => Effect.andThen(Deferred.succeed(inJournal, undefined), Deferred.await(inMirror)))),
        );
        yield* Deferred.await(inJournal);
        const fill = yield* Effect.forkChild(pages.paged("a", messageFill("c-1", Date.now(), epoch)));
        const ended = yield* Effect.result(Effect.timeout(Effect.all([Fiber.join(write), Fiber.join(fill)]), "5 seconds"));
        return { ended: Result.isSuccess(ended), rows: storeRows(root, "a", `SELECT id FROM entity WHERE scope = '${thread("c-1")}' ORDER BY id`) };
      }),
    );
    expect(seen).toEqual({ ended: true, rows: [["c-1-m1"], ["c-1-m2"], ["c-1-m3"]] });
  });

  test("a write that holds the message scope lock and a page fill of that scope both end within 5 s, and the fill stores nothing", async () => {
    const root = await installation();
    const seen = await opened(root, ({ device, handles, journal, claimed }) =>
      Effect.gen(function* () {
        const epoch = yield* Effect.orDie(journal.fenceOf("a", scopeFenceOf("message")));
        const locked = yield* Deferred.make<void>();
        const go = yield* Deferred.make<void>();
        let borrows = 0;
        const waiting: Pick<typeof handles, "borrow"> = {
          borrow: (account, use) => Effect.suspend(() => (++borrows === 1 ? Effect.andThen(Deferred.succeed(locked, undefined), Effect.andThen(Deferred.await(go), handles.borrow(account, use))) : handles.borrow(account, use))),
        };
        const { pages, journalOf } = makeAnswers({ handles: waiting, journal: device });
        const writes = journalOf(journal);
        const claim = yield* claimed(["c-1-m9"]);
        const write = yield* Effect.forkChild(Effect.andThen(Effect.orDie(writes.handoff(claim, Effect.void)), committed(writes, claim)));
        yield* Deferred.await(locked);
        const fill = yield* Effect.forkChild(pages.paged("a", messageFill("c-1", Date.now(), epoch)));
        yield* suspended;
        yield* Deferred.succeed(go, undefined);
        const ended = yield* Effect.result(Effect.timeout(Effect.all([Fiber.join(write), Fiber.join(fill)]), "5 seconds"));
        return { ended: Result.isSuccess(ended), rows: storeRows(root, "a", `SELECT id FROM entity WHERE scope = '${thread("c-1")}'`), coverage: coverageOf(root) };
      }),
    );
    expect(seen).toEqual({ ended: true, rows: [], coverage: [] });
  });

  test("B7 a stored message page is found by its declared text and not by its id, under a searchable range", async () => {
    const root = await installation();
    const seen = await opened(root, ({ pages, journal, handles }) =>
      Effect.gen(function* () {
        const epoch = yield* Effect.orDie(journal.fenceOf("a", scopeFenceOf("message")));
        yield* pages.paged("a", messageFill("c-1", Date.now(), epoch));
        const found = (query: string) => Effect.map(Effect.orDie(handles.borrow("a", ({ mirror }) => search({ query, accounts: [{ account: "a", scopes: [thread("c-1")], mirror }] }))), ({ hits }) => [...new Set(hits.map(({ id }) => id))]);
        return { text: yield* found("Message 2"), id: yield* found("c-1-m2"), coverage: coverageOf(root) };
      }),
    );
    expect(seen).toEqual({ text: ["c-1-m2"], id: [], coverage: [[thread("c-1"), "searchable"]] });
  });
});
