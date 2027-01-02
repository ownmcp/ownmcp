import { describe, expect, test } from "bun:test";
import path from "node:path";
import { Deferred, Effect } from "effect";
import { SqlClient } from "effect/sql";
import { type AtCommitPoint, type CommitPoint, generationRows, slotDigest, versionsOf } from "./generation.ts";
import { type Mirror, mirrorMigrations } from "./mirror.ts";
import { search } from "./search.ts";
import { mirrorAt, observation, runMirror, unicode } from "./test/mirror-support.ts";
import { fixedGrowth, keyOf, scratch } from "./test/support.ts";
import { open } from "./store.ts";
import { Unicode, type UnicodeService } from "./unicode.ts";

const child = path.join(import.meta.dir, "test", "rebuild-child.ts");

const loaded = versionsOf(unicode);

const aged: UnicodeService = { ...unicode, info: { ...unicode.info, versions: { ...unicode.info.versions, data: "79.0" } } };

const ids = (mirror: Mirror, query: string) =>
  Effect.map(search({ query, rows: 5_000, bytes: 8_388_608, responseBytes: 8_388_608, accounts: [{ account: "a", scopes: ["granted"], mirror }] }), (page) => page.hits.map(({ id }) => id));

const raw = (file: string) =>
  runMirror(
    Effect.scoped(
      Effect.gen(function* () {
        const sql = yield* open({ path: file, key: keyOf(5), identity: "account", generation: "retained", migrations: mirrorMigrations });
        return { rows: yield* generationRows(sql), prior: yield* slotDigest(sql, "a") };
      }),
    ),
  );

const populated = (file: string, count: number) =>
  runMirror(
    Effect.scoped(
      Effect.gen(function* () {
        const { mirror, sql } = yield* mirrorAt(file, "fresh");
        for (let index = 0; index < count; index++) yield* mirror.put(observation(`m${index}`, `harbour note ${index}`));
        yield* sql`UPDATE search_generation SET data = '79.0'`;
      }),
    ),
  );

const drift: AtCommitPoint = (point, slot) =>
  point === "before C*" ? Effect.flatMap(SqlClient.SqlClient, (sql) => sql.unsafe(`INSERT INTO search_${slot} (rowid, text) VALUES (1, 'drift posting')`)).pipe(Effect.asVoid) : Effect.void;

const answer = (mirror: Mirror) =>
  Effect.map(search({ query: "harbour", accounts: [{ account: "a", scopes: ["granted"], mirror }] }), ({ progress: [entry] }) => (entry?.state === "unavailable" ? entry.reason : "served"));

const recorded = (points: CommitPoint[]): AtCommitPoint => (point) => Effect.sync(() => void points.push(point));

describe("search generations", () => {
  for (const [halt, atKill, settled] of [
    ["C1", { a: { state: "validated", data: "79.0", cursor: null }, b: { state: "building", data: loaded.data, cursor: 500 } }, "rebuilt"],
    ["before C*", { a: { state: "validated", data: "79.0", cursor: null }, b: { state: "building", data: loaded.data, cursor: 1_001 } }, "rebuilt"],
    ["C*", { a: { state: "building", data: "79.0", cursor: null }, b: { state: "validated", data: loaded.data, cursor: null } }, "current"],
  ] as const) {
    test(`a rebuild killed at ${halt} restarts to exactly one validated slot under the loaded versions with every hit once`, async () => {
      await scratch(async (directory) => {
        const file = path.join(directory, "a.db");
        await populated(file, 1_001);
        const killed = Bun.spawn([process.execPath, child, file, halt], { stdout: "pipe", stderr: "pipe" });
        const [stdout, code] = await Promise.all([killed.stdout.text(), killed.exited]);
        const before = await raw(file);
        const after = await runMirror(
          Effect.gen(function* () {
            const { mirror } = yield* mirrorAt(file, "retained");
            return { settled: yield* mirror.settled, hits: yield* ids(mirror, "harbour") };
          }),
        );
        const { rows } = await raw(file);
        expect({ stdout, killed: code !== 0 || killed.signalCode === "SIGKILL" }).toEqual({ stdout: "", killed: true });
        expect(before.rows).toMatchObject([
          { slot: "a", ...atKill.a },
          { slot: "b", ...atKill.b },
        ]);
        expect(rows.filter(({ state }) => state === "validated")).toEqual([{ slot: "b", state: "validated", ...loaded, cursor: null }]);
        expect(after.settled).toBe(settled);
        expect(after.hits.toSorted()).toEqual(Array.from({ length: 1_001 }, (_, index) => `m${index}`).toSorted());
      });
    }, 300_000);
  }

  test("a rebuild whose new slot fails validation answers GenerationFailed and keeps the prior slot byte-equal, also after a restart", async () => {
    await scratch(async (directory) => {
      const file = path.join(directory, "a.db");
      await populated(file, 5);
      const before = await raw(file);
      const failed = await runMirror(
        Effect.gen(function* () {
          const { mirror } = yield* mirrorAt(file, "retained", mirrorMigrations, { atCommitPoint: drift });
          return { settled: yield* mirror.settled, search: yield* answer(mirror) };
        }),
      );
      const between = await raw(file);
      const restarted = await runMirror(
        Effect.gen(function* () {
          const { mirror } = yield* mirrorAt(file, "retained");
          return { settled: yield* mirror.settled, search: yield* answer(mirror) };
        }),
      );
      const after = await raw(file);
      expect([failed, restarted]).toEqual([
        { settled: "failed", search: "GenerationFailed" },
        { settled: "failed", search: "GenerationFailed" },
      ]);
      expect(between.rows).toMatchObject([
        { slot: "a", state: "validated", data: "79.0" },
        { slot: "b", state: "failed", data: loaded.data },
      ]);
      expect([between.prior, after.prior]).toEqual([before.prior, before.prior]);
    });
  });

  for (const [late, settled, rows] of [
    [400_000, "BoundReached", [{ slot: "a", state: "validated", data: "79.0" }, { slot: "b", state: "building", data: loaded.data }]],
    [100, "rebuilt", [{ slot: "a", state: "building", data: "79.0" }, { slot: "b", state: "validated", data: loaded.data }]],
  ] as const) {
    test(`a rebuild that a late write of ${late} bytes reaches after its last sample is ${settled === "rebuilt" ? "published" : "stopped before publication"}`, async () => {
      await scratch(async (directory) => {
        const file = path.join(directory, "a.db");
        await runMirror(
          Effect.scoped(
            Effect.gen(function* () {
              const { mirror, sql } = yield* mirrorAt(file, "fresh");
              for (let index = 0; index < 5; index++) yield* mirror.put(observation(`m${index}`, `harbour note ${index} ${"y".repeat(4_000)}`));
              yield* sql`UPDATE search_generation SET data = '79.0'`;
            }),
          ),
        );
        const reached = Deferred.makeUnsafe<void>();
        const gate = Deferred.makeUnsafe<void>();
        const paused: AtCommitPoint = (point) => (point === "before C*" ? Effect.andThen(Deferred.succeed(reached, undefined), Deferred.await(gate)) : Effect.void);
        const outcome = await runMirror(
          Effect.gen(function* () {
            const growth = yield* fixedGrowth([directory], 2 ** 40);
            const { mirror } = yield* mirrorAt(file, "retained", mirrorMigrations, { atCommitPoint: paused, growth: { reserve: growth.reserve, pool: growth.poolOf(file) } });
            yield* Deferred.await(reached);
            yield* mirror.put(observation("late", `harbour late ${"z".repeat(late)}`));
            yield* Deferred.succeed(gate, undefined);
            return yield* Effect.match(mirror.settled, { onFailure: (error) => error._tag, onSuccess: (done) => done });
          }),
        );
        expect({ settled: outcome, rows: (await raw(file)).rows }).toMatchObject({ settled, rows });
      });
    });
  }

  test("a prior generation revalidates from its dirty set without C0, and a validated slot indexes another engine's writes at open", async () => {
    await scratch(async (directory) => {
      const file = path.join(directory, "a.db");
      const withUnicode = <A, E, R>(service: UnicodeService, effect: Effect.Effect<A, E, R>) => Effect.provideService(effect, Unicode, service);
      const revalidation: CommitPoint[] = [];
      const reopened: CommitPoint[] = [];
      const outcome = await runMirror(
        Effect.gen(function* () {
          yield* Effect.scoped(Effect.flatMap(mirrorAt(file, "fresh"), ({ mirror }) => mirror.put(observation("m1", "harbour one"))));
          const newer = yield* Effect.scoped(
            withUnicode(
              aged,
              Effect.gen(function* () {
                const { mirror } = yield* mirrorAt(file, "retained");
                const settled = yield* mirror.settled;
                yield* mirror.put(observation("m2", "harbour two"));
                yield* mirror.put(observation("m1", "harbour moved", { revision: 2 }));
                yield* mirror.put(observation("m3", "harbour three"));
                yield* mirror.remove("message", "m3", "granted", 2);
                return settled;
              }),
            ),
          );
          const prior = yield* Effect.scoped(
            Effect.gen(function* () {
              const { mirror } = yield* mirrorAt(file, "retained", mirrorMigrations, { atCommitPoint: recorded(revalidation) });
              return { settled: yield* mirror.settled, slot: (yield* mirror.active).slot, harbour: yield* ids(mirror, "harbour"), one: yield* ids(mirror, "one"), moved: yield* ids(mirror, "moved") };
            }),
          );
          const failedNewer = yield* Effect.scoped(
            withUnicode(
              aged,
              Effect.gen(function* () {
                const { mirror } = yield* mirrorAt(file, "retained", mirrorMigrations, { atCommitPoint: drift });
                const settled = yield* mirror.settled;
                yield* mirror.put(observation("m4", "harbour four"));
                return settled;
              }),
            ),
          );
          const { mirror } = yield* mirrorAt(file, "retained", mirrorMigrations, { atCommitPoint: recorded(reopened) });
          return { newer, prior, failedNewer, current: { settled: yield* mirror.settled, harbour: yield* ids(mirror, "harbour") } };
        }),
      );
      expect(outcome).toEqual({
        newer: "rebuilt",
        prior: { settled: "rebuilt", slot: "a", harbour: ["m1", "m2"], one: [], moved: ["m1"] },
        failedNewer: "failed",
        current: { settled: "current", harbour: ["m1", "m2", "m4"] },
      });
      expect({ revalidation, reopened }).toEqual({ revalidation: ["joined 1", "before C*", "caught up 1", "C*"], reopened: [] });
    });
  });
});
