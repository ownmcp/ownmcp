import { describe, expect, test } from "bun:test";
import type { Change } from "@ownmcp.dev/bridge-sdk/connect";
import { makeIntakeStore } from "@ownmcp.dev/mirror/intake";
import type { Lifetime } from "@ownmcp.dev/mirror/lifetime";
import { Effect, type Scope } from "effect";
import { makeLog, type Provided, runLifetime, seeded, storeFile, vaultOf } from "../../../../packages/mirror/test/lifetime-support.ts";
import { columnsWith } from "../../../../packages/mirror/test/mirror-support.ts";
import { fixedGrowth, scratch } from "../../../../packages/mirror/test/support.ts";
import { emptied, said } from "../../test/bridge/changes.ts";
import { account, batch, current, refusalOf } from "../../test/bridge/intake-desk.ts";
import { stores } from "../daemon.ts";
import { type IntakeOptions, makeIntake } from "./intake-commit.ts";

const secret = "marzipan";

const count = 1_200;

const deletion = emptied("ThreadDeleted", "garden", { last: "10:00", occurrence: "d1" });

const messages = [...Array.from({ length: count }, (_, index) => said(`n${index}`, `Violet ${secret} ${index}`, { sent: "09:00" })), said("other", "Violet elsewhere", { chat: "yard", sent: "09:00" })];

const back = said("back", "Violet again", { sent: "10:30" });

interface Desk {
  readonly opened: Effect.Effect<Lifetime, unknown, Provided | Scope.Scope>;
  readonly wakes: () => number;
}

const withDesk = <A>(use: (desk: Desk) => Effect.Effect<A, unknown, Provided>) =>
  scratch((root) =>
    runLifetime(
      makeLog(),
      vaultOf([["a", "g1"]]),
      Effect.gen(function* () {
        yield* seeded(root, [["a", "g1"]]);
        const growth = yield* fixedGrowth([root], 2 ** 40);
        let wakes = 0;
        const acquire = stores.mirror((name, generation) => storeFile(root, name, generation), growth, undefined, () => Effect.sync(() => void (wakes += 1)));
        return yield* use({ opened: acquire({ account: "a", generation: "g1", epoch: 1 }), wakes: () => wakes });
      }),
    ),
  );

const intakeOn = ({ mirror, sql }: Lifetime, options: Partial<IntakeOptions> = {}) => makeIntake({ account, journal: { fenceOf: () => Effect.succeed(0) }, mirror, sql, ...options });

const stoppedDeletion = ({ opened }: Desk, later: ReadonlyArray<Change> = []) =>
  Effect.scoped(
    Effect.gen(function* () {
      const store = yield* opened;
      const intake = intakeOn(store);
      yield* intake.begins;
      yield* intake.takes(batch([...messages, ...later]), current);
      const stops = intakeOn(store, { betweenParts: Effect.die(new Error("the store closed")) });
      return { refusal: yield* refusalOf(stops.takes(batch([deletion]), current)), sequence: yield* sequenceOf(store) };
    }),
  );

const sequenceOf = ({ sql }: Lifetime) => Effect.map(sql<{ readonly sequence: number }>`SELECT sequence FROM change_log`, ([row]) => row?.sequence ?? 0);

const heldIn = ({ sql }: Lifetime) => Effect.map(sql<{ readonly id: string }>`SELECT json_extract(id, '$[0]') AS id FROM entity WHERE kind = 'message' AND removed_at IS NULL AND id LIKE '[%' ORDER BY id`, (rows) => rows.map(({ id }) => id));

const isLeft = ({ sql }: Lifetime) => Effect.map(makeIntakeStore(sql).unfinishedBounds, (bounds) => bounds.length > 0);

const isFinished = (store: Lifetime): Effect.Effect<void, unknown> => Effect.flatMap(isLeft(store), (left) => (left ? Effect.andThen(Effect.sleep("5 millis"), isFinished(store)) : Effect.void));

const ends = (store: Lifetime) =>
  Effect.gen(function* () {
    yield* isFinished(store);
    yield* store.mirror.settled;
    yield* store.mirror.cleaned;
    return { held: yield* heldIn(store), words: yield* columnsWith(store.sql, secret) };
  });

describe("a deletion of a chat that stopped behind its first part", () => {
  test("goes on when the store opens without a bridge, and the opening does not wait for it", async () => {
    const outcome = await withDesk((desk) =>
      Effect.gen(function* () {
        const { refusal } = yield* stoppedDeletion(desk);
        return yield* Effect.scoped(
          Effect.gen(function* () {
            const store = yield* desk.opened;
            const isOpenEarly = yield* isLeft(store);
            return { refusal, isOpenEarly, ...(yield* ends(store)) };
          }),
        );
      }),
    );
    expect(outcome).toEqual({ refusal: "store", isOpenEarly: true, held: ["other"], words: [] });
  });

  test("lets a write and a read in between its parts", async () => {
    const outcome = await withDesk((desk) =>
      Effect.gen(function* () {
        yield* stoppedDeletion(desk);
        return yield* Effect.scoped(
          Effect.gen(function* () {
            const store = yield* desk.opened;
            const intake = intakeOn(store);
            const seen: Array<number> = [];
            for (let at = 0; yield* isLeft(store); at += 1) {
              yield* intake.takes(batch([said(`new${at}`, "Violet new", { chat: "hall", sent: "11:00" })]), current);
              seen.push((yield* heldIn(store)).filter((id) => id.startsWith("n") && !id.startsWith("new")).length);
              yield* Effect.yieldNow;
            }
            return { between: new Set(seen.filter((left) => left > 0)).size > 1, held: (yield* ends(store)).held.length - seen.length };
          }),
        );
      }),
    );
    expect(outcome).toEqual({ between: true, held: 1 });
  });

  test("is told to the app once when a bridge begins beside it", async () => {
    const told = (work: (store: Lifetime) => Effect.Effect<unknown, unknown>) =>
      withDesk((desk) =>
        Effect.gen(function* () {
          const { sequence } = yield* stoppedDeletion(desk);
          const before = desk.wakes();
          return yield* Effect.scoped(
            Effect.gen(function* () {
              const store = yield* desk.opened;
              yield* work(store);
              const end = yield* ends(store);
              return { ...end, told: (yield* sequenceOf(store)) - sequence, wakes: desk.wakes() - before };
            }),
          );
        }),
      );
    const alone = await told(() => Effect.void);
    const beside = await told((store) => Effect.all([intakeOn(store).begins, intakeOn(store).begins], { concurrency: "unbounded" }));
    expect(alone).toMatchObject({ held: ["other"], words: [], told: count - 125 });
    expect(beside).toEqual(alone);
  });

  test("goes on at the next opening after the store closed in the middle", async () => {
    const outcome = await withDesk((desk) =>
      Effect.gen(function* () {
        yield* stoppedDeletion(desk);
        const rests: Array<number> = [];
        for (let opening = 0; opening < 2; opening += 1)
          yield* Effect.scoped(
            Effect.gen(function* () {
              const store = yield* desk.opened;
              const before = (yield* heldIn(store)).length;
              while ((yield* heldIn(store)).length === before) yield* Effect.yieldNow;
              rests.push((yield* heldIn(store)).length);
            }),
          );
        return { isLess: rests.every((rest, at) => rest > 1 && rest < (rests[at - 1] ?? count)), end: yield* Effect.scoped(Effect.flatMap(desk.opened, ends)) };
      }),
    );
    expect(outcome).toEqual({ isLess: true, end: { held: ["other"], words: [] } });
  });

  test("keeps the newer messages of a chat that came back", async () => {
    const outcome = await withDesk((desk) => Effect.andThen(stoppedDeletion(desk, [back]), Effect.scoped(Effect.flatMap(desk.opened, ends))));
    expect(outcome).toEqual({ held: ["back", "other"], words: [] });
  });
});
