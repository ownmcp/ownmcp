import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import path from "node:path";
import { Deferred, Effect, Exit, Fiber, Scope } from "effect";
import type { SqlClient } from "effect/sql";
import type { AtCommitPoint } from "./generation.ts";
import { type Mirror, mirrorMigrations, openMirror } from "./mirror.ts";
import { search } from "./search.ts";
import { searchChecked } from "./snapshot.ts";
import { storeWorker } from "./store-thread.ts";
import type { Request } from "./store-worker.ts";
import { batch, change } from "./test/changelog-support.ts";
import { columnsWith, runMirror } from "./test/mirror-support.ts";
import { keyOf, scratch } from "./test/support.ts";

const secret = "\u{F0001}\u{F0002}\u{F0003}";

const names = (prefix: string, count: number) => Array.from({ length: count }, (_, at) => `${prefix}${at}`);

const early = names("early", 20);
const goes = names("gone", 40);
const stays = names("stay", 40);
const large = names("large", 5);

const largeBody = "x".repeat(1_000_000);

const storeAt = (file: string, generation: "fresh" | "retained") => ({ path: file, key: keyOf(5), identity: "account", generation, migrations: mirrorMigrations }) as const;

const seeded = async (directory: string) => {
  const file = path.join(directory, "a.db");
  await runMirror(
    Effect.scoped(
      Effect.flatMap(openMirror(storeAt(file, "fresh"), { proven: () => Effect.never }), ({ mirror, sql }) =>
        Effect.gen(function* () {
          yield* mirror.commit(batch([...[...early, ...goes].map((id) => change(`harbour ${secret} ${id}`, { id })), ...stays.map((id) => change(`harbour ${id}`, { id }))]));
          yield* mirror.commit(batch(early.map((id) => change(null, { id, at: 5 }))));
          yield* sql`PRAGMA wal_checkpoint(TRUNCATE)`;
        }),
      ),
    ),
  );
  return file;
};

const found = (mirror: Mirror) =>
  Effect.map(search({ query: "harbour", rows: 5_000, bytes: 8_388_608, responseBytes: 8_388_608, accounts: [{ account: "a", scopes: ["granted"], mirror }] }), ({ hits }) => hits.map(({ id }) => id).toSorted());

const held = (sql: SqlClient.SqlClient) => Effect.map(sql<{ readonly id: string }>`SELECT id FROM entity WHERE removed_at IS NULL ORDER BY id`, (rows) => rows.map(({ id }) => id).toSorted());

const heldCopies = () => {
  let isHeld = false;
  let release: (() => void) | undefined;
  const posted = Promise.withResolvers<void>();
  const worker = () => {
    const own = storeWorker();
    const send = own.postMessage.bind(own);
    return Object.assign(own, {
      postMessage: (request: Request, transfer: Array<Bun.Transferable>) => {
        if (!isHeld || request.job._tag !== "Copy") return send(request, transfer);
        isHeld = false;
        release = () => send(request, transfer);
        posted.resolve();
      },
    });
  };
  return { worker, holdsNext: () => void (isHeld = true), posted: posted.promise, release: () => release?.() };
};

type Kind = "copy" | "deletion" | "switch";

interface Step {
  readonly begins: Effect.Effect<unknown, unknown>;
  readonly ends: Effect.Effect<unknown, unknown>;
}

const ordered = (kinds: ReadonlyArray<Kind>): ReadonlyArray<ReadonlyArray<Kind>> => [[], ...kinds.flatMap((kind) => ordered(kinds.filter((other) => other !== kind)).map((rest) => [kind, ...rest]))];

const firstLife = (file: string, order: ReadonlyArray<Kind>, isOverlapping: boolean) =>
  runMirror(
    Effect.gen(function* () {
      const copies = heldCopies();
      const reached = Deferred.makeUnsafe<void>();
      const released = Deferred.makeUnsafe<void>();
      const at: AtCommitPoint = (point) => (point === "before C*" ? Effect.andThen(Deferred.succeed(reached, undefined), Deferred.await(released)) : Effect.void);
      const saved = new Set([...goes, ...stays]);
      const scope = yield* Scope.make();
      const { mirror, sql } = yield* Effect.provideService(openMirror({ ...storeAt(file, "retained"), worker: copies.worker }, { atCommitPoint: at }), Scope.Scope, scope);
      const removes = (ids: ReadonlyArray<string>) => Effect.tap(mirror.commit(batch(ids.map((id) => change(null, { id, at: 5 })))), () => Effect.sync(() => ids.forEach((id) => saved.delete(id))));
      const steps: Record<Kind, Step> = {
        copy: {
          begins: Effect.gen(function* () {
            copies.holdsNext();
            yield* mirror.commit(batch(large.map((id) => change(largeBody, { id, text: "harbour" }))));
            for (const id of large) saved.add(id);
            yield* Effect.promise(() => copies.posted);
          }),
          ends: Effect.sync(copies.release),
        },
        deletion: { begins: removes(goes.slice(0, 20)), ends: removes(goes.slice(20)) },
        switch: { begins: Deferred.await(reached), ends: Effect.andThen(Deferred.succeed(released, undefined), isOverlapping ? Effect.void : mirror.cleaned) },
      };
      const looks: Array<boolean> = [];
      const look = Effect.gen(function* () {
        const hits = yield* found(mirror);
        looks.push(hits.join() === [...saved].toSorted().join() && (yield* held(sql)).join() === hits.join());
      });
      let last: Kind | undefined;
      for (const kind of order) {
        yield* steps[kind].begins;
        yield* look;
        if (!isOverlapping) yield* steps[kind].ends;
        else if (last !== undefined) yield* steps[last].ends;
        last = kind;
        yield* look;
      }
      const closing = yield* Effect.forkChild(Scope.close(scope, Exit.void), { startImmediately: true });
      if (isOverlapping && last !== undefined) yield* Effect.exit(steps[last].ends);
      yield* Fiber.join(closing);
      return { saved: [...saved].toSorted(), looks, isLogGone: !existsSync(`${file}-wal`) };
    }),
  );

const nextLife = (file: string) =>
  runMirror(
    Effect.gen(function* () {
      const { mirror, sql } = yield* openMirror(storeAt(file, "retained"));
      const atOnce = { held: yield* held(sql), hits: yield* found(mirror) };
      yield* mirror.commit(batch(goes.map((id) => change(null, { id, at: 5 }))));
      yield* mirror.cleaned;
      yield* searchChecked(sql);
      const lines = yield* sql<Record<string, string>>`PRAGMA integrity_check`;
      return { atOnce, held: yield* held(sql), hits: yield* found(mirror), words: yield* columnsWith(sql, secret), lines: lines.flatMap((line) => Object.values(line)) };
    }),
  );

describe("a copy of the log, a deletion and a change of the index", () => {
  for (const isOverlapping of [false, true])
    for (const order of ordered(["copy", "deletion", "switch"]))
      test(`lose nothing and bring nothing back when the app ends ${order.length === 0 ? "before all of them" : `after ${order.join(", then ")}`}${isOverlapping ? ", each beginning before the last one ended" : ""}`, async () => {
        await scratch(async (directory) => {
          const file = await seeded(directory);
          const { saved, looks, isLogGone } = await firstLife(file, order, isOverlapping);
          const { atOnce, ...end } = await nextLife(file);
          const rest = saved.filter((id) => !id.startsWith("gone"));
          expect({ looks, isLogGone, atOnce, end }).toEqual({
            looks: order.flatMap(() => [true, true]),
            isLogGone: true,
            atOnce: { held: saved, hits: saved },
            end: { held: rest, hits: rest, words: [], lines: ["ok"] },
          });
        });
      });
});
