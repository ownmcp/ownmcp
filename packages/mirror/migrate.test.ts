import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { cpSync, existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { Deferred, Effect, Fiber, type Scope } from "effect";
import { SqlClient } from "effect/sql";
import { keyFor } from "./credential.ts";
import { type Handles, mirrorAcquire } from "./lifetime.ts";
import { mirrorMigrations } from "./mirror.ts";
import { copyOf, makeMigrator, type MigrationOptions, partialOf } from "./migrate.ts";
import { digestOf } from "./snapshot.ts";
import { volumeGrowth } from "./storage-authority.ts";
import { type Migrations, migrationsTable, open, opened } from "./store.ts";
import { handlesAt, makeLog, markerBody, observation, openFence, outcome, type Provided, runLifetime, seeded, storeFile, vaultOf } from "./test/lifetime-support.ts";
import { baseSet, before, chainSet, directSet, foldedHits, history, idsOf, nextSet, through } from "./test/migration-sets.ts";
import { batch, event, newsOf } from "./test/changelog-support.ts";
import { columnsWith, logOf, mirrorAt, observation as rowOf, runMirror } from "./test/mirror-support.ts";
import { fillingGrowth, fixedGrowth, keyOf, limitedVolumes, onVolume, scratch } from "./test/support.ts";

const refs = [
  ["a", "g1"],
  ["b", "g1"],
] as const;

const seed = (root: string) => runLifetime(makeLog(), vaultOf(refs), Effect.andThen(seeded(root, refs), openFence(root, "fresh")));

type Body<A> = (handles: Handles, migrator: ReturnType<typeof makeMigrator>) => Effect.Effect<A, unknown, Provided | Scope.Scope>;

const migrating = <A>(root: string, migrations: Migrations, body: Body<A>, extra: Partial<MigrationOptions> = {}, capacity?: number) =>
  runLifetime(
    makeLog(),
    vaultOf(refs),
    Effect.gen(function* () {
      const fence = yield* openFence(root, "retained");
      const log = makeLog();
      return yield* Effect.scoped(
        Effect.gen(function* () {
          const handles = yield* handlesAt(root, fence, refs, log, { acquire: mirrorAcquire((account, generation) => storeFile(root, account, generation), migrations) });
          return yield* body(handles, makeMigrator({ handles, migrations, fileOf: (account, generation) => storeFile(root, account, generation), growth: yield* (capacity === undefined ? volumeGrowth([root]) : fixedGrowth([root], capacity)), ...extra }));
        }),
      );
    }),
  );

const inspected = <A>(root: string, migrations: Migrations, read: Effect.Effect<A, unknown, SqlClient.SqlClient>, file = storeFile(root, "a", "g1")) =>
  runLifetime(
    makeLog(),
    vaultOf(refs),
    Effect.gen(function* () {
      const key = yield* keyFor({ purpose: "mirror", account: "a", generation: "g1" }, "retained");
      const sql = yield* opened({ path: file, key, identity: "a", generation: "retained", migrations });
      return yield* Effect.provideService(read, SqlClient.SqlClient, sql);
    }),
  );

const digested = (root: string, migrations: Migrations) =>
  runLifetime(
    makeLog(),
    vaultOf(refs),
    Effect.gen(function* () {
      const key = yield* keyFor({ purpose: "mirror", account: "a", generation: "g1" }, "retained");
      return yield* digestOf(yield* open({ path: storeFile(root, "a", "g1"), key, identity: "a", generation: "retained", migrations }), [migrationsTable]);
    }),
  );

const fileHash = (file: string) => createHash("sha256").update(readFileSync(file)).digest("hex");

describe("store migration N to N+1 and N+2 under the gate", () => {
  const child = path.join(import.meta.dir, "test", "migration-child.ts");
  const run = async (root: string, step: string) => {
    const spawned = Bun.spawn([process.execPath, child, root, step], { stdout: "pipe", stderr: "pipe" });
    const [stdout, code] = await Promise.all([new Response(spawned.stdout).text(), spawned.exited]);
    const last = stdout.trim().split("\n").at(-1) ?? "";
    return { code, stdout, last: last.startsWith("{") ? (JSON.parse(last) as unknown) : null };
  };

  for (const [step, history] of [
    ["kill-inside", idsOf(baseSet)],
    ["kill-after", idsOf(chainSet())],
  ] as const) {
    test(`a migration killed ${step === "kill-inside" ? "before" : "after"} its commit leaves one complete schema, and the next migration completes and removes the copy`, async () => {
      await scratch(async (root) => {
        expect((await run(root, "seed")).code).toBe(0);
        const killed = await run(root, step);
        expect(killed.code).not.toBe(0);
        expect(killed.stdout).toContain(step === "kill-inside" ? "killed-inside" : "killed-after");
        expect((await run(root, "inspect")).last).toEqual({ history, copy: true });
        expect((await run(root, "migrate")).last).toEqual({ marker: true, history: idsOf(chainSet()), folded: 1, copy: false });
      });
    });
  }

  test("N to N+1, and N to N+2 by the chain and by a direct step, keep the marker, and the chain and the direct step produce equal table digests", async () => {
    await scratch(async (root) => {
      const seedRoot = path.join(root, "seed");
      await seed(seedRoot);
      const copies = Object.fromEntries(["next", "chain", "direct"].map((name) => [name, path.join(root, name)]));
      for (const copy of Object.values(copies)) cpSync(seedRoot, copy, { recursive: true });
      const sets: Record<string, Migrations> = { next: nextSet, chain: chainSet(), direct: directSet };
      const read = (handles: Handles) => handles.borrow("a", ({ mirror }) => Effect.map(mirror.get("message", "marker-a-g1"), (row) => row?.body === markerBody("a", "g1")));
      const results: Record<string, unknown> = {};
      for (const [name, copy] of Object.entries(copies)) {
        const set = sets[name] ?? baseSet;
        results[name] = { marker: await migrating(copy, set, (handles, migrator) => Effect.andThen(migrator.migrate("a", "g1"), read(handles))), history: await inspected(copy, set, history) };
      }
      expect(results).toEqual({ next: { marker: true, history: idsOf(nextSet) }, chain: { marker: true, history: idsOf(chainSet()) }, direct: { marker: true, history: idsOf(directSet) } });
      expect(await digested(copies["chain"] ?? "", chainSet())).toBe(await digested(copies["direct"] ?? "", directSet));
    });
  });

  test("a migration keeps the generation of the log, its number and the number of each row", async () => {
    await scratch(async (root) => {
      await seed(root);
      const numbers = (handles: Handles) => handles.borrow("a", ({ read }) => Effect.all({ log: logOf(read), rows: read`SELECT id, seq FROM entity ORDER BY id` }));
      const before = await migrating(root, baseSet, (handles) => Effect.andThen(handles.borrow("a", ({ mirror }) => mirror.put(observation("later", "a second change"))), numbers(handles)));
      const after = await migrating(root, chainSet(), (handles, migrator) => Effect.andThen(migrator.migrate("a", "g1"), numbers(handles)));
      const kept = { log: { generation: 1, sequence: 2 }, rows: [{ id: "later", seq: 2 }, { id: "marker-a-g1", seq: 1 }] };
      expect({ before, after }).toEqual({ before: kept, after: kept });
    });
  });

  test("a log from before the times of its changes keeps every row, and an entity removed before the move takes no late words after its return", async () => {
    await scratch(async (root) => {
      const file = path.join(root, "earlier.db");
      const stateOf = (sql: SqlClient.SqlClient) =>
        Effect.all({
          digest: digestOf(sql, [migrationsTable, "change_occurrence", "entity"]),
          log: logOf(sql),
          rows: sql`SELECT entry, kind, id, scope, class, max_age_ms, read_at, attribution, body, body_bytes, revision, removed_at, conflict, fence_epoch, digest, text, stamp, seq, source, source_epoch, source_revision FROM entity ORDER BY id`,
        });
      const outcome = await runMirror(
        Effect.gen(function* () {
          const opening = (generation: "fresh" | "retained", migrations: Migrations) => open({ path: file, key: keyOf(5), identity: "account", generation, migrations });
          const seen = (sql: SqlClient.SqlClient) => Effect.all({ state: stateOf(sql), history: Effect.provideService(history, SqlClient.SqlClient, sql) });
          const earlier = yield* Effect.scoped(
            Effect.gen(function* () {
              const sql = yield* opening("fresh", before(mirrorMigrations, "0009_change_times"));
              yield* sql`INSERT INTO entity (kind, id, scope, class, read_at, attribution, body, body_bytes, revision, removed_at, seq) VALUES ('message', 'listed', 'granted', 'log', 10, '{"author":null}', 'body', 4, 10, NULL, 1), ('message', 'gone', 'granted', 'log', 20, '{"author":null}', '', 0, 19, 20, 2)`;
              yield* sql`INSERT INTO change_gap (seq, source, epoch, start, noticed_at, kinds) VALUES (3, 'stream', 'e1', '20', 30, '["message"]')`;
              yield* sql`INSERT INTO change_checkpoint (source, scope, epoch, token) VALUES ('stream', 'all', 'e1', '23')`;
              yield* sql`UPDATE change_log SET generation = 4, sequence = 3`;
              return yield* seen(sql);
            }),
          );
          const later = yield* Effect.scoped(Effect.flatMap(opening("retained", through(mirrorMigrations, "0009_change_times")), seen));
          const { mirror, sql } = yield* mirrorAt(file, "retained");
          const cleared = yield* sql`SELECT id, cleared_at AS clearedAt, source_at AS sourceAt FROM entity ORDER BY id`;
          yield* mirror.put(rowOf("gone", "back", { readAt: 40, revision: 40 }));
          yield* mirror.commit(batch([event("late", "secret words", { id: "gone", at: 15, text: "secret words", digest: "secret words" })]));
          return { earlier, later, cleared, left: yield* columnsWith(sql, "secret words"), last: (yield* newsOf(sql)).at(-1) };
        }),
      );
      expect(outcome.earlier.state).toMatchObject({ log: { generation: 4, sequence: 3 }, rows: [{ id: "gone", seq: 2 }, { id: "listed", seq: 1 }] });
      expect(outcome.later).toEqual({ state: outcome.earlier.state, history: [...outcome.earlier.history, 9] });
      expect(outcome).toMatchObject({ cleared: [{ id: "gone", clearedAt: 20, sourceAt: null }, { id: "listed", clearedAt: null, sourceAt: null }], left: [], last: "5 stream/late kept gone removed" });
    });
  });

  test("a failure planted inside the index rebuild rolls the whole migration set back, and the copy stays", async () => {
    await scratch(async (root) => {
      await seed(root);
      const failed = await migrating(root, chainSet(), (_, migrator) => Effect.map(Effect.exit(migrator.migrate("a", "g1")), outcome), { atRebuild: () => Effect.die(new Error("planted rebuild failure")) });
      const after = await inspected(
        root,
        chainSet(),
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const sensitive = yield* sql<{ readonly id: number }>`SELECT rowid AS id FROM search_a WHERE search_a MATCH '"zebra"'`;
          return { history: yield* history, folded: yield* foldedHits, sensitive: sensitive.length };
        }),
      );
      expect({ failed, ...after, copy: existsSync(copyOf(storeFile(root, "a", "g1"))) }).toEqual({ failed: "defect", history: idsOf(baseSet), folded: 0, sensitive: 1, copy: true });
    });
  });

  test("a run killed between removing the old copy's side files and renaming its fresh export over the old copy leaves the old copy complete", async () => {
    await scratch(async (root) => {
      expect((await run(root, "seed")).code).toBe(0);
      expect((await run(root, "kill-inside")).code).not.toBe(0);
      const killed = await run(root, "kill-partial");
      expect(killed.stdout).toContain("killed-partial");
      const copy = copyOf(storeFile(root, "a", "g1"));
      expect({ copy: existsSync(copy), partial: existsSync(partialOf(storeFile(root, "a", "g1"))) }).toEqual({ copy: true, partial: true });
      expect(await inspected(root, baseSet, history, copy)).toEqual(idsOf(baseSet));
    });
  });

  test("a failure after the commit keeps the migration copy with the history before the migration", async () => {
    await scratch(async (root) => {
      await seed(root);
      const failed = await migrating(root, chainSet(), (_, migrator) => Effect.map(Effect.exit(migrator.migrate("a", "g1")), outcome), { at: (step) => (step === "committed" ? Effect.die(new Error("planted failure after the commit")) : Effect.void) });
      const copied = await inspected(root, baseSet, history, copyOf(storeFile(root, "a", "g1")));
      expect({ failed, history: await inspected(root, chainSet(), history), copied }).toEqual({ failed: "defect", history: idsOf(chainSet()), copied: idsOf(baseSet) });
    });
  });

  test("a run that finds the copy of a committed migration and refuses a future schema leaves that copy unchanged", async () => {
    await scratch(async (root) => {
      expect((await run(root, "seed")).code).toBe(0);
      expect((await run(root, "kill-after")).code).not.toBe(0);
      const copy = copyOf(storeFile(root, "a", "g1"));
      const before = fileHash(copy);
      const refused = await migrating(root, baseSet, (_, migrator) => Effect.match(migrator.migrate("a", "g1"), { onFailure: (error) => (error._tag === "StoreRefused" ? error.reason : error._tag), onSuccess: () => "migrated" }));
      expect({ refused, copy: existsSync(copy) && fileHash(copy) === before }).toEqual({ refused: "FutureSchema", copy: true });
    });
  });

  test("a migration refused growth for its copy writes no copy and leaves the store at its history", async () => {
    await scratch(async (root) => {
      await seed(root);
      const refused = await migrating(root, chainSet(), (_, migrator) => Effect.match(migrator.migrate("a", "g1"), { onFailure: (error) => error._tag, onSuccess: () => "migrated" }), {}, 4096);
      const file = storeFile(root, "a", "g1");
      expect({ refused, history: await inspected(root, chainSet(), history), copy: existsSync(copyOf(file)), partial: existsSync(partialOf(file)) }).toEqual({ refused: "StorageFull", history: idsOf(baseSet), copy: false, partial: false });
    });
  });

  for (const [limit, base] of limitedVolumes) {
    test.skipIf(base === undefined)(`a migration whose ${limit} runs out after its grant fails with StorageFull on the ${limit}, and the store opens at its history`, async () => {
      await onVolume(base, async (root) => {
        await seed(root);
        const before = await inspected(root, chainSet(), history);
        const growth = fillingGrowth(Effect.runSync(fixedGrowth([root], 2 ** 40)), root);
        const failed = await migrating(root, chainSet(), (_, migrator) => Effect.match(migrator.migrate("a", "g1"), { onFailure: (error) => error, onSuccess: () => "migrated" }), { growth });
        expect({ failed, history: await inspected(root, chainSet(), history) }).toEqual({ failed: { _tag: "StorageFull", store: "the mirror of account a", limit }, history: before });
      });
    });
  }

  test("a future schema is refused before any write to the store file", async () => {
    await scratch(async (root) => {
      await seed(root);
      await migrating(root, chainSet(), (_, migrator) => migrator.migrate("a", "g1"));
      const before = fileHash(storeFile(root, "a", "g1"));
      const refused = await migrating(root, baseSet, (_, migrator) => Effect.match(migrator.migrate("a", "g1"), { onFailure: (error) => (error._tag === "StoreRefused" ? error.reason : error._tag), onSuccess: () => "migrated" }));
      expect({ refused, same: fileHash(storeFile(root, "a", "g1")) === before, copy: existsSync(copyOf(storeFile(root, "a", "g1"))) }).toEqual({ refused: "FutureSchema", same: true, copy: false });
    });
  });

  test("a write of B acknowledged while A's migration holds its copy is present after A's migration commits", async () => {
    await scratch(async (root) => {
      await seed(root);
      const copied = Deferred.makeUnsafe<void>();
      const proceed = Deferred.makeUnsafe<void>();
      const result = await migrating(
        root,
        chainSet(),
        (handles, migrator) =>
          Effect.gen(function* () {
            const migrating = yield* Effect.forkChild(migrator.migrate("a", "g1"));
            yield* Deferred.await(copied);
            const written = yield* handles.borrow("b", ({ mirror }) => mirror.put(observation("b-during", "written while A migrates")));
            const held = migrating.pollUnsafe() === undefined;
            yield* Deferred.succeed(proceed, undefined);
            yield* Fiber.join(migrating);
            const b = yield* handles.borrow("b", ({ mirror }) => Effect.map(mirror.get("message", "b-during"), (row) => row?.body));
            const a = yield* handles.borrow("a", ({ sql }) => Effect.provideService(history, SqlClient.SqlClient, sql));
            return { written, held, b, a };
          }),
        { at: (step) => (step === "copied" ? Effect.andThen(Deferred.succeed(copied, undefined), Deferred.await(proceed)) : Effect.void) },
      );
      expect(result).toEqual({ written: "stored", held: true, b: "written while A migrates", a: idsOf(chainSet()) });
    });
  });
});
