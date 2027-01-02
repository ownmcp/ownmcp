import { describe, expect, test } from "bun:test";
import path from "node:path";
import { DateTime, Effect, Redacted } from "effect";
import type { SqlClient } from "effect/sql";
import { Carrier } from "./carrier.ts";
import type { Change } from "./changelog.ts";
import { type IntakeStore, makeIntakeStore, type Marker, messageEntity, messageScope, type Note, type SavedAlias, type Trace } from "./intake.ts";
import { type Mirror, mirrorMigrations } from "./mirror.ts";
import { open } from "./store.ts";
import { batch, event } from "./test/changelog-support.ts";
import { before } from "./test/migration-sets.ts";
import { columnsWith, mirrorAt, observation, runMirror } from "./test/mirror-support.ts";
import { carrier, keyOf, scratch } from "./test/support.ts";

const at = (time: string) => DateTime.makeUnsafe(`2026-12-01T${time}:00.000Z`);

interface Said {
  readonly chat?: string;
  readonly by?: string | null;
  readonly sent?: string;
  readonly number?: number;
}

const said = (id: string, { chat = "garden", by = "ada", sent = "10:00", number = 1 }: Said = {}): Change => ({
  kind: "message",
  id: messageEntity(id, chat),
  scope: messageScope(chat),
  arrivedAt: number,
  revision: { epoch: "bridge", number },
  removed: false,
  body: JSON.stringify({ id, timestamp: DateTime.formatIso(at(sent)) }),
  attribution: { author: by === null ? null : { id: by, name: null } },
  text: "",
});

const gone = (id: string, { chat = "garden", number = 2 }: Said = {}): Change => ({ kind: "message", id: messageEntity(id, chat), scope: messageScope(chat), arrivedAt: number, revision: { epoch: "bridge", number }, removed: true });

const named = (kind: string, id: string): Change => ({ kind, id, scope: kind, arrivedAt: 1, revision: { epoch: "bridge", number: 1 }, removed: false, body: JSON.stringify({ name: id }), attribution: { author: null }, text: id });

const group = (kind: SavedAlias["kind"], ...ids: ReadonlyArray<string>): ReadonlyArray<Note> => ids.map((id) => ({ _tag: "AliasSaved", alias: { kind, id, group: ids[0] ?? id } }));

const traced = (id: string, { what = "deleted", thread = "garden", author = "", editedAt = null, filesAt = null }: Partial<Trace> = {}): Note => ({ _tag: "TraceSaved", trace: { what, id, thread, author, editedAt, filesAt } });

const marked = (id: string, { kind = "thread", removedAt = null, isUnsure = false, through = null }: Partial<Marker> = {}): Note => ({ _tag: "MarkerSaved", marker: { kind, id, removedAt, isUnsure, through } });

interface Desk {
  readonly intake: IntakeStore;
  readonly mirror: Mirror;
  readonly sql: SqlClient.SqlClient;
  readonly commit: (...changes: ReadonlyArray<Change>) => Effect.Effect<unknown, unknown>;
}

const onDesk = <A>(use: (desk: Desk) => Effect.Effect<A, unknown>, own: Carrier["Service"] = carrier) =>
  scratch((directory) =>
    runMirror(
      Effect.gen(function* () {
        const { mirror, sql } = yield* Effect.provideService(mirrorAt(path.join(directory, "a.db"), "fresh"), Carrier, own);
        return yield* use({ intake: makeIntakeStore(sql), mirror, sql, commit: (...changes) => mirror.commit(batch(changes)) });
      }),
    ),
  );

const idsOf = (entities: ReadonlyArray<{ readonly id: string }>) => entities.map(({ id }) => id).toSorted();

describe("a store from before the chat bridges", () => {
  test("keeps every row, and the new tables are empty", async () => {
    await scratch(async (directory) => {
      const file = path.join(directory, "a.db");
      const rows = (sql: SqlClient.SqlClient) => sql`SELECT * FROM entity ORDER BY entry`;
      const outcome = await runMirror(
        Effect.gen(function* () {
          const earlier = yield* Effect.scoped(
            Effect.gen(function* () {
              const sql = yield* open({ path: file, key: keyOf(5), identity: "account", generation: "fresh", migrations: before(mirrorMigrations, "0010_bridge_intake") });
              yield* sql`INSERT INTO entity (kind, id, scope, class, max_age_ms, read_at, attribution, body, body_bytes, revision, removed_at, seq) VALUES
                ('message', 'one', 'granted', 'log', NULL, 10, '{"author":null}', 'first', 5, 10, NULL, 1),
                ('message', 'two', 'granted', 'log', NULL, 20, '{"author":null}', 'second', 6, 20, NULL, 2),
                ('message', 'three', 'granted', 'cache', 60000, 30, '{"author":null}', 'third', 5, 30, NULL, 0),
                ('message', 'four', 'granted', 'cache', 60000, 40, '{"author":null}', 'fourth', 6, 40, NULL, 0)`;
              return yield* rows(sql);
            }),
          );
          const later = yield* Effect.match(
            Effect.gen(function* () {
              const { sql } = yield* mirrorAt(file, "retained");
              const tables = yield* sql<{ readonly name: string }>`SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'intake_%' ORDER BY name`;
              const counts = yield* Effect.forEach(tables, ({ name }) => Effect.map(sql`SELECT * FROM ${sql(name)}`, (held) => `${name} ${held.length}`));
              return { rows: yield* rows(sql), counts };
            }),
            { onFailure: (error) => ({ rows: `${error}`, counts: [] }), onSuccess: (value) => value },
          );
          return { earlier, later };
        }),
      );
      expect(outcome.earlier).toHaveLength(4);
      expect(outcome.later).toEqual({ rows: outcome.earlier, counts: ["intake_alias 0", "intake_file 0", "intake_history 0", "intake_left 0", "intake_marker 0", "intake_open 0", "intake_post 0", "intake_trace 0"] });
    });
  });
});

describe("what is saved around a message", () => {
  test("ids that begin alike each find their own row", async () => {
    const ids = ["1234", "12345", '1234"', "123"];
    const found = await onDesk(({ intake, commit }) => Effect.andThen(commit(...ids.map((id) => said(id))), Effect.forEach(ids, (id) => Effect.map(intake.around({ messages: [id] }), ({ entities }) => idsOf(entities)))));
    expect(found).toEqual(ids.map((id) => [messageEntity(id, "garden")]));
  });

  test("aliases in several steps give one group", async () => {
    const found = await onDesk(({ intake, commit }) =>
      Effect.gen(function* () {
        yield* commit(...["a", "b", "c", "d"].map((id) => said(id)));
        yield* intake.keep([...group("message", "a", "b"), ...group("message", "c", "d")]);
        const { aliases } = yield* intake.around({ messages: ["b", "c"] });
        yield* intake.keep(aliases.map(({ kind, id }) => ({ _tag: "AliasSaved", alias: { kind, id, group: "a" } })));
        return yield* Effect.forEach(["a", "b", "c", "d"], (id) => Effect.map(intake.around({ messages: [id] }), ({ entities, aliases: held }) => ({ rows: entities.length, ids: idsOf(held) })));
      }),
    );
    expect(found).toEqual(["a", "b", "c", "d"].map(() => ({ rows: 4, ids: ["a", "b", "c", "d"] })));
  });

  test("the group comes with its rows, traces and bounds from every chat, and with the other ids of its people and chats", async () => {
    const found = await onDesk(({ intake, commit }) =>
      Effect.gen(function* () {
        yield* commit(said("one", { chat: "garden", by: "ada" }), said("two", { chat: "kitchen", by: "bo" }), said("two", { chat: "cellar", by: null }), said("three", { chat: "attic" }), named("thread", "kitchen-hidden"), named("person", "bo-hidden"), named("room", "r1"));
        yield* commit(gone("two", { chat: "cellar" }));
        yield* intake.keep([...group("message", "one", "two"), ...group("thread", "kitchen", "kitchen-hidden"), ...group("person", "bo", "bo-hidden"), ...group("person", "cy", "cy-hidden")]);
        yield* intake.keep([traced("one", { thread: "yard", author: "cy" }), traced("three", { thread: "attic" }), marked("kitchen-hidden", { through: at("10:05") }), marked("attic", { through: at("10:06") }), marked("r1", { kind: "room", isUnsure: true })]);
        const around = yield* intake.around({ messages: ["one"], rows: [{ kind: "room", id: "r1" }] });
        return { rows: around.entities.map(({ kind, id, number, body }) => `${kind} ${id} ${number} ${body === null ? "away" : "here"}`).toSorted(), traces: around.traces.map(({ id, thread, author }) => `${id} ${thread} ${author}`), markers: idsOf(around.markers), aliases: idsOf(around.aliases) };
      }),
    );
    expect(found).toEqual({
      rows: ['message ["one","garden"] 1 here', 'message ["two","cellar"] 2 away', 'message ["two","kitchen"] 1 here', "person bo-hidden 1 here", "room r1 1 here", "thread kitchen-hidden 1 here"],
      traces: ["one yard cy"],
      markers: ["kitchen-hidden", "r1"],
      aliases: ["bo", "bo-hidden", "cy", "cy-hidden", "kitchen", "kitchen-hidden", "one", "two"],
    });
  });

  test("a trace without a chat or an author comes with each message of its group, and with no other message", async () => {
    const traces = [["", ""], ["garden", ""], ["", "ada"], ["garden", "ada"]] as const;
    const found = await onDesk(({ intake, commit }) =>
      Effect.gen(function* () {
        yield* commit(said("other"));
        yield* intake.keep([...group("message", "old", "new"), ...traces.map(([thread, author]) => traced("old", { thread, author })), traced("third", { thread: "", author: "" })]);
        return yield* Effect.forEach(["old", "new", "other"], (id) => Effect.map(intake.around({ messages: [id] }), ({ traces: held }) => held.map(({ thread, author }) => [thread, author]).toSorted()));
      }),
    );
    const all = traces.map((one) => [...one]).toSorted();
    expect(found).toEqual([all, all, []]);
  });
});

describe("what a change leaves behind", () => {
  test("a message comes with every kind of trace, and only the taken one goes", async () => {
    const found = await onDesk(({ intake }) =>
      Effect.gen(function* () {
        const held = Effect.map(intake.around({ messages: ["m1"] }), ({ traces }) => traces.map(({ what, author }) => `${what} ${author}`).toSorted());
        yield* intake.keep([traced("m1"), traced("m1", { what: "missed", author: "ada" }), traced("m1", { what: "missed", author: "bo" }), traced("m1", { what: "reaction" })]);
        const saved = yield* held;
        yield* intake.keep([{ _tag: "TraceTaken", trace: { what: "missed", id: "m1", thread: "garden", author: "ada", editedAt: null, filesAt: null } }]);
        return { saved, rest: yield* held };
      }),
    );
    expect(found).toEqual({ saved: ["deleted ", "missed ada", "missed bo", "reaction "], rest: ["deleted ", "missed bo", "reaction "] });
  });

  test("a marker has the time and the doubt of the last removal", async () => {
    const found = await onDesk(({ intake }) =>
      Effect.gen(function* () {
        yield* intake.keep([marked("garden", { removedAt: at("10:01") }), marked("garden", { removedAt: at("10:05"), isUnsure: true })]);
        return (yield* intake.around({ threads: ["garden"] })).markers;
      }),
    );
    expect(found).toEqual([{ kind: "thread", id: "garden", removedAt: at("10:05"), isUnsure: true, through: null }]);
  });

  test("an emptied chat is finished once its bound is applied, and a later bound opens it again", async () => {
    const [early, late] = [at("10:05"), at("10:09")];
    const found = await onDesk(({ intake, commit }) =>
      Effect.gen(function* () {
        const states: Array<ReadonlyArray<string>> = [];
        const look = Effect.gen(function* () {
          const unfinished = yield* intake.unfinishedBounds;
          const rest = yield* Effect.forEach(unfinished, ({ id, through }) => (through === null ? Effect.succeed([]) : intake.messagesIn({ thread: id, until: through, limit: 10 })));
          states.push([...unfinished.map(({ id }) => id), ...idsOf(rest.flat())]);
        });
        yield* commit(said("m1"), said("m2"));
        yield* intake.keep([marked("garden", { through: early }), marked("kitchen", { through: early })]);
        yield* commit(gone("m1"));
        yield* look;
        yield* commit(gone("m2"));
        yield* intake.keep([{ _tag: "BoundApplied", thread: "garden", through: early }]);
        yield* look;
        yield* intake.keep([{ _tag: "BoundApplied", thread: "kitchen", through: early }]);
        const { markers } = yield* intake.around({ messages: ["m0"], threads: ["garden"] });
        yield* intake.keep([marked("garden", { through: late })]);
        yield* look;
        yield* intake.keep([{ _tag: "BoundApplied", thread: "garden", through: late }, { _tag: "BoundApplied", thread: "garden", through: early }]);
        yield* look;
        return { states, bound: markers.map(({ through }) => through) };
      }),
    );
    expect(found).toEqual({ states: [["garden", "kitchen", '["m2","garden"]'], ["kitchen"], ["garden"], []], bound: [early] });
  });

  test("a chat keeps the later of two bounds in both orders, and a marker without one takes none away", async () => {
    const [early, late] = [at("10:01"), at("10:05")];
    const found = await onDesk(({ intake }) =>
      Effect.gen(function* () {
        yield* intake.keep([marked("garden", { through: early }), marked("garden", { through: late }), marked("kitchen", { through: late }), marked("kitchen", { through: early, removedAt: late, isUnsure: true }), marked("kitchen"), marked("cellar", { removedAt: early })]);
        return yield* intake.unfinishedBounds;
      }),
    );
    expect(found.toSorted((left, right) => left.id.localeCompare(right.id))).toEqual([{ kind: "thread", id: "garden", removedAt: null, isUnsure: false, through: late }, { kind: "thread", id: "kitchen", removedAt: null, isUnsure: false, through: late }]);
  });

  test("a trace has its last times until it is taken", async () => {
    const trace = { what: "missed", id: "m1", thread: "garden", author: "ada", editedAt: at("10:05"), filesAt: null } as const;
    const found = await onDesk(({ intake }) =>
      Effect.gen(function* () {
        const held = Effect.map(intake.around({ messages: ["m1"] }), ({ traces }) => traces);
        yield* intake.keep([traced("m1", { ...trace, editedAt: at("10:01") }), traced("m1", trace), traced("m1", { what: "deleted" })]);
        const saved = yield* held;
        yield* intake.keep([{ _tag: "TraceTaken", trace }]);
        return { saved, rest: (yield* held).map(({ what }) => what) };
      }),
    );
    expect(found).toEqual({ saved: [{ what: "deleted", id: "m1", thread: "garden", author: "", editedAt: null, filesAt: null }, trace], rest: ["deleted"] });
  });

  test("an occurrence is known as left until a commit has it, and only from its own source", async () => {
    const found = await onDesk(({ intake, mirror }) =>
      Effect.gen(function* () {
        const asked = ["edit", "sent", "new"];
        yield* mirror.commit(batch([event("sent", "words")]));
        yield* intake.keep([{ _tag: "OccurrenceLeft", occurrence: "edit" }, { _tag: "OccurrenceLeft", occurrence: "edit" }]);
        const earlier = [...(yield* intake.recorded("stream", asked))];
        const elsewhere = [...(yield* intake.recorded("another", ["sent"]))];
        yield* mirror.commit(batch([event("edit", "new words")]));
        const between = [...(yield* intake.recorded("stream", ["edit"]))];
        yield* intake.keep([{ _tag: "OccurrenceCommitted", occurrence: "edit" }]);
        return { earlier, elsewhere, between, left: yield* intake.recorded("another", ["edit"]) };
      }),
    );
    expect(found).toEqual({ earlier: [["edit", "left"], ["sent", "committed"]], elsewhere: [], between: [["edit", "committed"]], left: new Map() });
  });
});

describe("the messages of a chat", () => {
  test("up to a time come from all ids of the chat, in parts, without the removed ones", async () => {
    const found = await onDesk(({ intake, commit }) =>
      Effect.gen(function* () {
        yield* intake.keep(group("thread", "garden", "garden-hidden"));
        yield* commit(said("m1", { sent: "10:00" }), said("m2", { sent: "10:05", chat: "garden-hidden" }), said("m3", { sent: "10:06" }), said("m4", { sent: "10:01", chat: "kitchen" }), said("m5", { sent: "10:02" }));
        yield* commit(gone("m5"));
        const until = (limit: number) => Effect.map(intake.messagesIn({ thread: "garden", until: at("10:05"), limit }), idsOf);
        const all = yield* until(10);
        const [part = ""] = yield* until(1);
        yield* commit({ kind: "message", id: part, scope: messageScope("garden"), arrivedAt: 2, revision: { epoch: "bridge", number: 2 }, removed: true });
        return { all, part, rest: yield* until(1), since: idsOf(yield* intake.messagesIn({ thread: "garden-hidden", since: at("10:05"), until: at("10:06"), limit: 10 })) };
      }),
    );
    expect(found).toEqual({ all: ['["m1","garden"]', '["m2","garden-hidden"]'], part: '["m1","garden"]', rest: ['["m2","garden-hidden"]'], since: ['["m2","garden-hidden"]', '["m3","garden"]'] });
  });

  test("a time beyond the year 9999 is the latest one", async () => {
    const far = DateTime.makeUnsafe(8_640_000_000_000_000);
    const found = await onDesk(({ intake, commit }) =>
      Effect.gen(function* () {
        const remote = { ...said("far"), body: JSON.stringify({ id: "far", timestamp: DateTime.formatIso(far) }) };
        yield* commit(said("near"), remote);
        const asked = [{ until: at("10:05") }, { until: far }, { since: at("10:05"), until: far }, { since: far, until: far }];
        return yield* Effect.forEach(asked, (range) => Effect.map(intake.messagesIn({ thread: "garden", ...range, limit: 10 }), idsOf));
      }),
    );
    expect(found).toEqual([['["near","garden"]'], ['["far","garden"]', '["near","garden"]'], ['["far","garden"]'], ['["far","garden"]']]);
  });

  test("an ended claim takes the ranges over its time, of its chats alone, and the end of a range is outside", async () => {
    const minute = (time: string) => DateTime.toEpochMillis(at(time));
    const found = await onDesk(({ intake, mirror, sql }) =>
      Effect.gen(function* () {
        const claims = (["garden", "garden-hidden", "kitchen"] as const).flatMap((chat) => ([["10:00", "10:05"], ["10:05", "10:10"]] as const).map(([from, to]) => ({ scope: messageScope(chat), start: minute(from), end: minute(to) })));
        for (const claim of claims) yield* mirror.verified({ ...claim, entity: "message", kind: "searchable", members: [], fenceEpoch: 0 });
        yield* mirror.verified({ scope: messageScope("garden"), entity: "message", kind: "membership", start: 0, end: minute("11:00"), fenceEpoch: 0 });
        yield* mirror.verified({ scope: "room", entity: "room", kind: "searchable", members: [], start: 0, end: minute("11:00"), fenceEpoch: 0 });
        const held = Effect.map(sql<{ readonly name: string }>`SELECT CASE WHEN start = 0 THEN kind || ' ' || entity ELSE scope || ' ' || strftime('%H:%M', start / 1000, 'unixepoch') END AS name FROM coverage ORDER BY rowid`, (rows) => rows.map(({ name }) => name.replace('message{"thread":"', "").replace('"}', "")));
        yield* intake.end({ threads: ["garden", "garden-hidden"], at: at("10:05") });
        const atTime = yield* held;
        yield* intake.end({ threads: ["garden"], at: null });
        const ofChat = yield* held;
        yield* intake.end({ threads: null, at: null });
        return { atTime, ofChat, ofAccount: yield* held };
      }),
    );
    const others = ["membership message", "searchable room"];
    expect(found).toEqual({ atTime: ["garden 10:00", "garden-hidden 10:00", "kitchen 10:00", "kitchen 10:05", ...others], ofChat: ["garden-hidden 10:00", "kitchen 10:00", "kitchen 10:05", ...others], ofAccount: others });
  });
});

describe("the messages that an alias can join", () => {
  const joined = (alias: Parameters<IntakeStore["joinedBy"]>[0], changes: ReadonlyArray<Change>, notes: ReadonlyArray<Note>) =>
    onDesk(({ intake, commit }) => Effect.andThen(Effect.andThen(commit(...changes), intake.keep(notes)), Effect.map(intake.joinedBy(alias), (ids) => ids.toSorted())));

  test("of a message are both groups", async () => {
    expect(await joined({ kind: "message", from: "a", to: "c" }, [], [...group("message", "a", "b"), ...group("message", "c", "d")])).toEqual(["a", "b", "c", "d"]);
  });

  test("of a chat are the ones that stand under both ids or have a trace", async () => {
    const changes = [said("both"), said("both", { chat: "garden-hidden" }), said("old"), said("new", { chat: "garden-hidden" }), said("traced"), said("alone"), said("elsewhere"), said("elsewhere", { chat: "kitchen" })];
    expect(await joined({ kind: "thread", from: "garden", to: "garden-hidden" }, changes, [...group("message", "old", "new"), traced("traced", { thread: "garden-hidden" }), traced("unseen", { what: "missed" }), traced("unread", { what: "reaction" }), traced("far", { thread: "kitchen" })])).toEqual(["both", "new", "old", "traced", "unread", "unseen"]);
  });

  test("of a chat with four ids are the ones that stand under two of them", async () => {
    const changes = [said("both"), said("both", { chat: "garden-hidden" }), said("alone")];
    const notes = [...group("thread", "garden", "garden-phone"), ...group("thread", "garden-hidden", "garden-tablet")];
    expect(await joined({ kind: "thread", from: "garden-phone", to: "garden-tablet" }, changes, notes)).toEqual(["both"]);
  });

  test("of a chat are also the ones whose other id was removed there", async () => {
    const found = await onDesk(({ intake, commit }) =>
      Effect.gen(function* () {
        yield* commit(said("old"), said("new", { chat: "garden-hidden" }));
        yield* commit(gone("old"));
        yield* intake.keep([...group("message", "old", "new"), traced("old", { thread: "" })]);
        return (yield* intake.joinedBy({ kind: "thread", from: "garden", to: "garden-hidden" })).toSorted();
      }),
    );
    expect(found).toEqual(["new", "old"]);
  });

  test("of a person are the ones with a trace of theirs, and their messages that stand under two ids in one chat", async () => {
    const changes = [
      said("both"),
      said("both", { chat: "garden-hidden", by: "ada-hidden" }),
      said("old"),
      said("new", { by: "ada-hidden" }),
      said("alone"),
      said("bo's", { by: "bo" }),
      said("bo's", { chat: "garden-hidden", by: "bo" }),
      said("near"),
      said("far", { chat: "kitchen", by: "ada-hidden" }),
    ];
    const notes = [...group("thread", "garden", "garden-hidden"), ...group("message", "old", "new"), ...group("message", "near", "far"), traced("deleted", { author: "ada-hidden" }), traced("another", { author: "bo" })];
    expect(await joined({ kind: "person", from: "ada", to: "ada-hidden" }, changes, notes)).toEqual(["both", "deleted", "new", "old"]);
    const others = [...group("person", "ada", "ada-phone"), ...group("person", "ada-hidden", "ada-tablet")];
    expect(await joined({ kind: "person", from: "ada-phone", to: "ada-tablet" }, changes, [...notes, ...others])).toEqual(["both", "deleted", "new", "old"]);
  });
});

describe("a question for the history", () => {
  test("is open until an answer ends it, and keeps the place that it reached", async () => {
    const found = await onDesk(({ intake }) =>
      Effect.gen(function* () {
        const seen = Effect.map(intake.question("q1"), (held) => held && `${held.thread} ${held.direction} ${held.reached} ${held.more} ${held.isDone}`);
        const before = yield* seen;
        yield* intake.asked({ request: "q1", thread: "garden", direction: "older" });
        const states = [before, yield* seen];
        for (const answer of [{ reached: "p5", more: "yes", isDone: false }, { reached: null, more: null, isDone: true }, { reached: "p9", more: "no", isDone: false }]) {
          yield* intake.answered("q1", answer);
          states.push(yield* seen);
        }
        yield* intake.answered("unknown", { reached: "p1", more: "no", isDone: true });
        return { states, unknown: yield* intake.question("unknown") };
      }),
    );
    expect(found).toEqual({ states: [undefined, "garden older null null false", "garden older p5 yes false", "garden older p5 yes true", "garden older p9 no true"], unknown: undefined });
  });

  test("the mark of an open intake tells whether it was there", async () => {
    const found = await onDesk(({ intake }) =>
      Effect.gen(function* () {
        const marks = [yield* intake.markOpen, yield* intake.markOpen];
        yield* intake.unmarkOpen;
        return [...marks, yield* intake.markOpen].map(({ wasOpen }) => wasOpen);
      }),
    );
    expect(found).toEqual([false, true, false]);
  });
});

describe("the place of a file", () => {
  const message = { kind: "message", id: messageEntity("m1", "garden") };
  const file = (id: string, locator?: string) => ({ id, ...(locator === undefined ? {} : { locator: Redacted.make(locator) }) });

  test("is replaced by a new one, stays without one, and goes with its file", async () => {
    const found = await onDesk(({ intake, commit }) =>
      Effect.gen(function* () {
        const places = Effect.forEach(["f1", "f2"], (id) => Effect.map(intake.locatorOf(message, id), (held) => held && Redacted.value(held)));
        yield* commit(said("m1"));
        yield* intake.saveFiles(message, [file("f1", "first"), file("f2", "second")]);
        const states = [yield* places];
        for (const files of [[file("f1"), file("f2", "newer")], [file("f2")], []]) {
          yield* intake.saveFiles(message, files);
          states.push(yield* places);
        }
        return states;
      }),
    );
    expect(found).toEqual([["first", "second"], ["first", "newer"], [undefined, "newer"], [undefined, undefined]]);
  });

  test("goes with its message, and a removed message takes none", async () => {
    const found = await onDesk(({ intake, mirror, sql, commit }) =>
      Effect.gen(function* () {
        const cached = observation("m9", "a copy", { retention: { class: "cache", maxAgeMs: 60_000 } });
        const save = (name: { readonly kind: string; readonly id: string }) => intake.saveFiles(name, [file("f1", "secret place")]);
        const held = Effect.map(columnsWith(sql, "secret place"), (columns) => columns.length);
        const counts: Array<number> = [];
        const after = (step: Effect.Effect<unknown, unknown>) => Effect.andThen(step, Effect.map(held, (count) => void counts.push(count)));
        yield* commit(said("m1"));
        yield* after(save(message));
        yield* after(commit(gone("m1")));
        yield* after(save(message));
        yield* commit(said("m1", { number: 3 }));
        yield* after(save(message));
        yield* after(mirror.remove(message.kind, message.id, messageScope("garden"), 9));
        yield* mirror.put(cached);
        yield* after(save(cached));
        yield* after(mirror.invalidate(cached.kind, cached.id));
        return counts;
      }),
    );
    expect(found).toEqual([1, 0, 0, 1, 0, 1, 0]);
  });
});

describe("a large store", () => {
  test("no question of the intake reads a whole table of messages, notes or occurrences, and the reads of today stay as they are", async () => {
    const texts = new Set<string>();
    const watched: Carrier["Service"] = {
      ...carrier,
      prepare: (connection, text) => {
        texts.add(text);
        return carrier.prepare(connection, text);
      },
    };
    const found = await onDesk(
      ({ intake, mirror, sql }) =>
        Effect.gen(function* () {
          const plansOf = (work: Effect.Effect<unknown, unknown>) =>
            Effect.gen(function* () {
              texts.clear();
              yield* work;
              const asked = [...texts].filter((text) => /^\s*(?:SELECT|DELETE|UPDATE|INSERT)/u.test(text));
              const plans = yield* Effect.forEach(asked, (text) => sql.unsafe<{ readonly detail: string }>(`EXPLAIN QUERY PLAN ${text}`, text.match(/\?/gu)?.map(() => 1) ?? []).unprepared);
              return plans.flat().map(({ detail }) => detail);
            });
          yield* mirror.cleaned;
          const names = { messages: ["m1"], threads: ["garden"], people: ["ada"], rows: [{ kind: "room", id: "r1" }] };
          const notes = [...group("message", "a", "b"), traced("m1"), marked("garden"), { _tag: "TraceTaken", trace: { what: "missed", id: "m1", thread: "", author: "", editedAt: null, filesAt: null } }, { _tag: "OccurrenceLeft", occurrence: "o1" }, { _tag: "OccurrenceCommitted", occurrence: "o1" }, { _tag: "BoundBegun", thread: "garden", through: at("10:00") }, { _tag: "BoundApplied", thread: "garden", through: at("10:00") }] satisfies ReadonlyArray<Note>;
          const intakePlans = yield* plansOf(
            Effect.all([
              intake.around(names),
              ...(["message", "person", "thread"] as const).map((kind) => intake.joinedBy({ kind, from: "a", to: "b" })),
              intake.messagesIn({ thread: "garden", until: at("10:00"), limit: 1 }),
              intake.heldIn(["garden"], { since: at("09:00"), until: at("10:00") }),
              intake.checkpoints("stream"),
              intake.unfinishedBounds,
              intake.recorded("stream", ["o1"]),
              intake.keep(notes),
              intake.asked({ request: "q1", thread: "garden", direction: "older" }),
              intake.answered("q1", { reached: null, more: null, isDone: true }),
              intake.question("q1"),
              intake.saveFiles({ kind: "message", id: "m1" }, [{ id: "f1", locator: Redacted.make("place") }]),
              intake.locatorOf({ kind: "message", id: "m1" }, "f1"),
            ]),
          );
          const today = yield* Effect.flatMap(mirror.active, (generation) =>
            plansOf(
              Effect.andThen(
                Effect.forEach(["cedar", "ce"], (needle) => mirror.candidates(generation, { needle, scopes: ["granted"], kinds: ["message"], after: 0, limit: 10 })),
                mirror.verified({ scope: "granted", entity: "message", kind: "searchable", members: ["m1"], start: 0, end: 1, fenceEpoch: 0 }),
              ),
            ),
          );
          return { byAuthor: intakePlans.filter((detail) => detail.includes("INDEX entity_author")).length, asked: intakePlans.length, whole: intakePlans.filter((detail) => /^SCAN (?!n\b|json_each\b|entity_leaving\b|CONSTANT ROW)/u.test(detail)), today: today.filter((detail) => /^(?:SCAN|SEARCH) (?:e|entity|search_a)\b|TEMP B-TREE/u.test(detail)) };
        }),
      watched,
    );
    expect(found.asked).toBeGreaterThan(20);
    expect(found.byAuthor).toBeGreaterThan(0);
    expect(found.whole).toEqual([]);
    expect(found.today).toEqual([
      expect.stringMatching(/^SCAN search_a VIRTUAL TABLE/u),
      "SEARCH e USING INTEGER PRIMARY KEY (rowid=?)",
      "SEARCH e USING INTEGER PRIMARY KEY (rowid>?)",
      "SEARCH e USING INDEX sqlite_autoindex_entity_1 (kind=? AND id=?)",
    ]);
  });
});
