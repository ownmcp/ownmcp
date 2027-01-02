import { describe, expect, test } from "bun:test";
import path from "node:path";
import { DateTime, Effect } from "effect";
import type { Change } from "./changelog.ts";
import { largeDeletion } from "./generation.ts";
import { makeIntakeStore, messageEntity, messageScope, type Note } from "./intake.ts";
import type { MirrorOptions } from "./mirror.ts";
import { search } from "./search.ts";
import { searchChecked } from "./snapshot.ts";
import { batch, caughtUp, event, type Logged, loggedAt, reader, storedOf } from "./test/changelog-support.ts";
import { columnsWith, runMirror } from "./test/mirror-support.ts";
import { scratch } from "./test/support.ts";

const secret = "\u{F0001}\u{F0002}\u{F0003}";

const at = (minute: number) => DateTime.makeUnsafe(Date.UTC(2026, 11, 1, 10, minute));

const bound = at(30);

interface Said {
  readonly id: string;
  readonly chat: string;
  readonly minute: number;
}

const many: ReadonlyArray<Said> = Array.from({ length: 2 * largeDeletion + 4 }, (_, minute) => ({ id: `early${minute}`, chat: "garden", minute }));

const other = { id: "other", chat: "garden-hidden", minute: 30 };

const early = [...many, other];

const stays = [
  { id: "later", chat: "garden", minute: 31 },
  { id: "elsewhere", chat: "kitchen", minute: 5 },
];

const nameOf = ({ id, chat }: Said) => messageEntity(id, chat);

const said = (one: Said): Change => {
  const text = `harbour ${early.includes(one) ? secret : "note"} ${one.id}`;
  return event(`said ${one.id}`, JSON.stringify({ timestamp: DateTime.formatIso(at(one.minute)), text }), { id: nameOf(one), scope: messageScope(one.chat), text });
};

const gone = (one: Said): Change => event(`gone ${one.id}`, null, { id: nameOf(one), scope: messageScope(one.chat), at: 1 });

const scopes = ["garden", "garden-hidden", "kitchen"].map(messageScope);

const allOf = (list: ReadonlyArray<Said>) => list.map(nameOf).toSorted();

const begun: Note = { _tag: "BoundBegun", thread: "garden", through: bound };
const applied: Note = { _tag: "BoundApplied", thread: "garden", through: bound };

const filled = ({ mirror, sql }: Logged) =>
  Effect.gen(function* () {
    yield* mirror.commit(batch([...early, ...stays].map(said)));
    yield* makeIntakeStore(sql).keep([
      { _tag: "AliasSaved", alias: { kind: "thread", id: "garden", group: "garden" } },
      { _tag: "AliasSaved", alias: { kind: "thread", id: "garden-hidden", group: "garden" } },
      { _tag: "MarkerSaved", marker: { kind: "thread", id: "garden", removedAt: null, isUnsure: false, through: bound } },
    ]);
  });

const part = ({ mirror, sql }: Logged, notes: ReadonlyArray<Note>, list: ReadonlyArray<Said>) => mirror.atomically(Effect.andThen(makeIntakeStore(sql).keep(notes), mirror.commit(batch(list.map(gone)))));

const found = ({ mirror }: Logged, query: string) =>
  Effect.map(search({ query, rows: 100, bytes: 1_048_576, responseBytes: 1_048_576, accounts: [{ account: "a", scopes, mirror }] }), ({ hits }) => hits.map(({ id }) => id).toSorted());

const candidatesOf = ({ mirror }: Logged) => Effect.flatMap(mirror.active, (generation) => Effect.map(mirror.candidates(generation, { needle: "harbour", scopes, after: 0, limit: 100 }), ({ rows }) => rows));

const reads = (log: Logged) =>
  Effect.gen(function* () {
    const { mirror, read } = log;
    const all = [...early, ...stays];
    const got = yield* Effect.forEach(all, (one) => mirror.get("message", nameOf(one)));
    const client = reader();
    yield* caughtUp(read, client, 7);
    const holds = yield* Effect.forEach(all, ({ chat, ...one }) => Effect.map(mirror.verified({ kind: "searchable", scope: messageScope(chat), entity: "message", start: 0, end: 1, fenceEpoch: 0, members: [nameOf({ chat, ...one })] }), (isHeld) => (isHeld ? [nameOf({ chat, ...one })] : [])));
    const shown = (lines: ReadonlyArray<string>) => lines.flatMap((line) => (line.endsWith(" removed") ? [] : [line.split(" ")[0]]));
    return {
      get: got.flatMap((one) => (one === undefined ? [] : [one.id])).toSorted(),
      long: yield* found(log, "harbour"),
      short: yield* found(log, "ha"),
      changes: shown(client.contents()),
      list: shown(yield* storedOf(read)),
      covered: holds.flat().toSorted(),
    };
  });

const only = (list: ReadonlyArray<Said>) => {
  const ids = allOf(list);
  return { get: ids, long: ids, short: ids, changes: ids, list: ids, covered: ids };
};

const inTurns = Effect.forEach(Array.from({ length: 30 }), () => Effect.promise(() => new Promise<void>((resolve) => void setImmediate(resolve))), { discard: true });

const onChats = <A>(use: (opened: (options?: Partial<MirrorOptions>) => ReturnType<typeof loggedAt>) => Effect.Effect<A, unknown, Effect.Services<ReturnType<typeof loggedAt>>>) =>
  scratch((directory) => {
    const file = path.join(directory, "a.db");
    let isFresh = true;
    return runMirror(
      use((options = {}) =>
        Effect.suspend(() => {
          const generation = isFresh ? "fresh" : "retained";
          isFresh = false;
          return loggedAt(file, generation, options);
        }),
      ),
    );
  });

describe("a chat that is emptied in parts", () => {
  test("is gone from every read with the first part, up to its bound and under each of its ids, also after a restart", async () => {
    const outcome = await onChats((opened) =>
      Effect.gen(function* () {
        const first = yield* Effect.scoped(
          Effect.gen(function* () {
            const log = yield* opened();
            yield* filled(log);
            const before = yield* reads(log);
            const [known] = (yield* candidatesOf(log)).filter(({ id }) => id === nameOf(other));
            if (known === undefined) return yield* Effect.die(new Error("the message is not found"));
            yield* part(log, [begun], many.slice(0, 2));
            return { before, during: yield* reads(log), body: yield* log.mirror.body(known, scopes), present: yield* log.mirror.present([known]) };
          }),
        );
        const again = yield* Effect.scoped(Effect.flatMap(opened(), reads));
        const last = yield* Effect.scoped(
          Effect.flatMap(opened(), (log) =>
            Effect.gen(function* () {
              yield* part(log, [applied], early.slice(2));
              yield* log.mirror.cleaned;
              return { ...(yield* reads(log)), words: yield* columnsWith(log.sql, secret), checked: yield* Effect.as(searchChecked(log.sql), true) };
            }),
          ),
        );
        return { ...first, again, last };
      }),
    );
    expect(outcome).toEqual({ before: only([...early, ...stays]), during: only(stays), body: undefined, present: [false], again: only(stays), last: { ...only(stays), words: [], checked: true } });
  });

  test("a client that read it before learns of each removal under a new number, and of none twice", async () => {
    const outcome = await onChats((opened) =>
      Effect.gen(function* () {
        const log = yield* opened();
        yield* filled(log);
        const [client, late] = [reader(), reader()];
        yield* caughtUp(log.read, client, 7);
        yield* part(log, [begun], early.slice(0, 3));
        yield* caughtUp(log.read, client, 7);
        yield* caughtUp(log.read, late, 7);
        const between = client.contents().filter((line) => line.endsWith(" removed")).length;
        yield* part(log, [applied], early.slice(3));
        yield* caughtUp(log.read, client, 7);
        yield* caughtUp(log.read, late, 7);
        return { between, client: client.contents(), late: late.contents(), stored: yield* storedOf(log.read), backwards: client.backwards() + late.backwards(), twice: client.occurrences.length - new Set(client.occurrences).size };
      }),
    );
    expect(outcome.between).toBe(3);
    expect(outcome.stored.filter((line) => line.endsWith(" removed"))).toHaveLength(early.length);
    expect(outcome.client).toEqual(outcome.stored);
    expect(outcome.late).toEqual(outcome.stored);
    expect({ backwards: outcome.backwards, twice: outcome.twice }).toEqual({ backwards: 0, twice: 0 });
  });

  test("has its words cleaned out of the index after its last part", async () => {
    const outcome = await onChats((opened) =>
      Effect.gen(function* () {
        const points: Array<string> = [];
        const log = yield* opened({ atCommitPoint: (point) => Effect.sync(() => void points.push(point)) });
        yield* filled(log);
        yield* log.mirror.cleaned;
        yield* part(log, [begun], early.slice(0, largeDeletion + 1));
        yield* inTurns;
        const during = [...points];
        yield* part(log, [applied], early.slice(largeDeletion + 1));
        yield* log.mirror.cleaned;
        return { during, runs: points.filter((point) => point === "C*").length, words: yield* columnsWith(log.sql, secret) };
      }),
    );
    expect(outcome).toEqual({ during: [], runs: 1, words: [] });
  });

  test("shows a message again that arrives for it after its last part", async () => {
    const back = { id: "back", chat: "garden", minute: 10 };
    const outcome = await onChats((opened) =>
      Effect.gen(function* () {
        const log = yield* opened();
        yield* filled(log);
        yield* part(log, [begun], early.slice(0, 3));
        yield* log.mirror.commit(batch([said(back)]));
        const during = yield* found(log, "harbour");
        yield* part(log, [applied], early.slice(3));
        return { during, after: yield* found(log, "harbour") };
      }),
    );
    expect(outcome).toEqual({ during: allOf(stays), after: allOf([...stays, back]) });
  });
});
