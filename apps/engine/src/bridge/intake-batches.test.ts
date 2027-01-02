import { describe, expect, test } from "bun:test";
import type { Change } from "@ownmcp.dev/bridge-sdk/connect";
import { mirrorScope } from "@ownmcp.dev/core/mirror-pages";
import { changes as newsAfter } from "@ownmcp.dev/mirror/changelog";
import { messageEntity, messageScope } from "@ownmcp.dev/mirror/intake";
import { search } from "@ownmcp.dev/mirror/search";
import { Deferred, Effect, Fiber, Logger } from "effect";
import { TestClock } from "effect/testing";
import { caseNamed } from "../../test/bridge/case-events.ts";
import { account as invented, chat, concealed, decodeChange, decodeEvent, deleted, edited, emptied, reacted, row, rowGone, said, text, unreacted } from "../../test/bridge/changes.ts";
import { account, batch, current, gap, inOneLife, joined, type Life, millis, now, onStore, page, question, refusalOf, step } from "../../test/bridge/intake-desk.ts";
import type { BridgeNews } from "./intake-commit.ts";

const garden = messageScope("garden");

const everything = "everywhere message+person+room+thread";

const closes = { betweenParts: Effect.die(new Error("the store closed")) };

const many = (count: number, words = "Number") => Array.from({ length: count }, (_, index) => said(`n${index}`, `${words} ${index}`));

const renumbered = (value: string) => step(null, value, { epoch: "second" });

describe("the place of a file", () => {
  const places = ["place-of-the-picture", "place-of-the-letter"];
  const files = [
    { id: "f1", locator: "place-of-the-picture" },
    { id: "f2", locator: "place-of-the-letter" },
  ];
  const kept = (life: Life) => Effect.map(life.sql<{ readonly attachment: string; readonly locator: string }>`SELECT attachment, locator FROM intake_file ORDER BY attachment`, (rows) => rows.map(({ attachment, locator }) => `${attachment} ${locator}`));
  const found = (life: Life) => Effect.map(Effect.forEach(places, life.columns), (columns) => columns.flat());
  const message = said("one", "First", { files });

  const ways: ReadonlyArray<readonly [string, Change, (life: Life) => Effect.Effect<unknown, unknown>]> = [
    ["the message is deleted", message, (life) => life.live(deleted("one"))],
    ["its chat is emptied", message, (life) => life.live(emptied("ThreadCleared", "garden", { last: "10:00" }))],
    ["its chat is deleted", message, (life) => life.live(emptied("ThreadDeleted", "garden", { last: "10:00", occurrence: "d1" }))],
    ["the message can be seen once", message, (life) => life.live(concealed("one", "view_once"))],
    ["the message expires", message, (life) => life.live(concealed("one", "expiring"))],
    ["the store removes the message", message, (life) => life.mirror.remove("message", messageEntity("one", "garden"), garden, millis(now) + 1)],
    ["the row is removed", row("r1", "First", { files }), (life) => life.live(rowGone("r1", { occurrence: "d1" }))],
  ];
  for (const [way, first, goes] of ways)
    test(`is in no table once ${way}, also when the first text comes again`, async () => {
      const outcome = await inOneLife((life) =>
        Effect.gen(function* () {
          yield* life.live(first);
          const before = yield* kept(life);
          yield* goes(life);
          const after = yield* found(life);
          yield* life.takes(batch([first], { source: "history" }), batch([first], { source: "repair" }));
          return { before, after, again: yield* found(life), overwrites: yield* life.sql`PRAGMA secure_delete` };
        }),
      );
      expect(outcome).toEqual({ before: ["f1 place-of-the-picture", "f2 place-of-the-letter"], after: [], again: [], overwrites: [{ secure_delete: 1 }] });
    });

  test("follows the list of files of each edit", async () => {
    const outcome = await inOneLife((life) =>
      Effect.gen(function* () {
        const after = (change: Change) => Effect.andThen(life.live(change), kept(life));
        yield* life.live(message);
        return [
          yield* after(edited("one", "Second", { at: "10:01" })),
          yield* after(edited("one", "Third", { at: "10:02", files: ["f1"] })),
          yield* after(edited("one", "Older", { at: "10:01", files: [] })),
          yield* after(edited("one", "Fourth", { at: "10:03", files: ["f1", { id: "f2", locator: "place-of-the-photo" }] })),
          yield* after(edited("one", "Fifth", { at: "10:04", files: [] })),
        ];
      }),
    );
    expect(outcome).toEqual([["f1 place-of-the-picture", "f2 place-of-the-letter"], ["f1 place-of-the-picture"], ["f1 place-of-the-picture"], ["f1 place-of-the-picture", "f2 place-of-the-photo"], []]);
  });

  test("goes with the files that a row no longer has", async () => {
    const outcome = await inOneLife((life) =>
      Effect.gen(function* () {
        const after = (change: Change) => Effect.andThen(life.live(change), kept(life));
        return [yield* after(row("r1", "First", { files })), yield* after(row("r1", "Second", { files: ["f1"] })), yield* after(row("r1", "Third")), yield* found(life)];
      }),
    );
    expect(outcome).toEqual([["f1 place-of-the-picture", "f2 place-of-the-letter"], ["f1 place-of-the-picture"], [], []]);
  });

  test("stays when a page brings the same files without it, and is the new one when the page has one", async () => {
    const outcome = await inOneLife((life) =>
      Effect.gen(function* () {
        yield* life.live(message);
        yield* life.asks("q1");
        yield* life.answers("q1", page([text("one", "First", { files: ["f1", "f2"] })]));
        const same = yield* kept(life);
        yield* life.asks("q2");
        yield* life.answers("q2", page([text("one", "First", { files: ["f1", { id: "f2", locator: "place-of-the-photo" }] })]));
        return { same, changed: yield* kept(life), lost: yield* life.lost };
      }),
    );
    expect(outcome).toEqual({ same: ["f1 place-of-the-picture", "f2 place-of-the-letter"], changed: ["f1 place-of-the-picture", "f2 place-of-the-photo"], lost: [] });
  });

  test("is no difference between two texts", async () => {
    const lost = await inOneLife((life) =>
      Effect.gen(function* () {
        yield* life.live(message, said("uno", "First", { files: ["f1", "f2"] }), said("two", "Second", { by: null, files: ["f1"] }));
        yield* life.takes(joined("message", "one", "uno"), batch([said("two", "Second", { files: [{ id: "f1", locator: "place-of-the-picture" }] })]));
        return yield* life.lost;
      }),
    );
    expect(lost).toEqual([]);
  });

  test("reaches no answer, no search, no list of changes, no refusal and no log", async () => {
    const lines: Array<string> = [];
    const logger = Logger.make((entry) => lines.push(JSON.stringify([entry.message, String(entry.cause)])));
    const outcome = await inOneLife((life) =>
      Effect.gen(function* () {
        const picture = [{ id: "f1", locator: "place-of-the-picture" }];
        yield* life.live(message, row("r1", "Room", { files: picture }));
        yield* life.asks("q1");
        const answer = yield* life.intake.answers(question("q1"), page([text("three", "Third", { files: picture })]), current);
        const shown = yield* life.intake.shows(text("four", "Fourth", { files: picture }));
        const entities = yield* Effect.forEach([["message", messageEntity("one", "garden")], ["message", messageEntity("three", "garden")], ["room", "r1"]] as const, ([kind, id]) => life.mirror.get(kind, id));
        const list = yield* newsAfter(life.read, { after: 0, limit: 100 });
        const pages = yield* search({ query: "place-of", accounts: [{ account: "a", mirror: life.mirror, scopes: [garden, mirrorScope("room")] }] });
        const refusal = yield* refusalOf(life.intake.takes(batch([said("five", "Fifth", { files: picture })], { checkpoint: step("7", "8") }), current));
        const columns = yield* found(life);
        const texts = [answer, shown, entities, list, pages, refusal].map((part) => String(Bun.inspect(part, { depth: 20 })) + JSON.stringify(part));
        const given = [...(answer?._tag === "Page" ? answer.rows : []), ...(shown === undefined ? [] : [shown])].map((one) => ({ id: `${one.id}`, files: one.contentState === "normal" ? one.attachments.map((file) => Object.keys(file)) : [] }));
        return { given, refusal, hits: pages.hits.length, isThere: texts.map((part) => part.includes("place-of")), columns };
      }).pipe(Effect.provide(Logger.layer([logger]))),
    );
    const long = () => decodeEvent({ _tag: "Batch", source: "live", changes: [{ _tag: "RowObserved", entity: "room", key: "r1", row: {}, attachments: [{ id: "f1", locator: "place-of".repeat(300) }] }] });
    let error = "";
    try {
      long();
    } catch (thrown) {
      error = String(thrown);
    }
    expect({ outcome, logged: lines.filter((line) => line.includes("place-of")), isRefused: error !== "", inError: error.includes("place-of") }).toEqual({
      outcome: { given: [{ id: "three", files: [["id"]] }, { id: "four", files: [["id"]] }], refusal: "batch", hits: 0, isThere: [false, false, false, false, false, false], columns: ["intake_file.locator", "intake_file.locator"] },
      logged: [],
      isRefused: true,
      inError: false,
    });
  });
});

describe("a batch of a bridge", () => {
  test("a row that came back stays when its removal arrives a second time", async () => {
    const held = await inOneLife((life) =>
      Effect.gen(function* () {
        const removal = [rowGone("r1", { at: "10:01", occurrence: "x1" })];
        yield* life.live(row("r1", "First", { at: "10:00" }));
        yield* life.takes(batch(removal), batch([row("r1", "Second", { at: "10:02", occurrence: "x2" })]), batch(removal));
        const live = yield* life.held;
        yield* life.takes(batch(removal, { source: "repair" }));
        return { live, repair: yield* life.held };
      }),
    );
    expect(held).toEqual({ live: ["room r1: Second"], repair: ["room r1: Second"] });
  });

  test("a row without times that came back stays when its removal arrives a second time, and a repair that cannot tell the order says so", async () => {
    const outcome = await inOneLife((life) =>
      Effect.gen(function* () {
        const [removal, back] = [rowGone("r1", { occurrence: "x1" }), row("r1", "Second", { occurrence: "x2" })];
        yield* life.live(row("r1", "First"));
        yield* life.takes(batch([removal]), batch([back]), batch([removal]));
        const live = yield* life.held;
        yield* life.takes(batch([removal, back], { source: "repair" }));
        return { live, held: yield* life.held, lost: yield* life.lost };
      }),
    );
    expect(outcome).toEqual({ live: ["room r1: Second"], held: [], lost: [`${mirrorScope("room")} room`] });
  });

  test("a removal that was lost with its worker comes again behind the saved checkpoint and counts once", async () => {
    const outcome = await onStore((starts) =>
      Effect.gen(function* () {
        const removal = batch([rowGone("r1")], { checkpoint: step("1", "2") });
        const begun = yield* starts((life) => Effect.andThen(life.takes(batch([row("r1", "First")], { checkpoint: step(null, "1") })), Effect.succeed(life.begun)));
        return yield* starts((life) =>
          Effect.gen(function* () {
            yield* life.takes(removal);
            const [held, sequence] = [yield* life.held, yield* life.sequence];
            yield* life.takes(removal);
            const isQuiet = sequence === (yield* life.sequence);
            yield* life.takes(batch([row("r1", "Second")], { checkpoint: step("2", "3") }), batch([row("r1", "Second")], { checkpoint: renumbered("1") }));
            return { begun: [begun, life.begun], held, isQuiet, back: yield* life.held };
          }),
        );
      }),
    );
    expect(outcome).toEqual({ begun: [[], [{ scope: "all", epoch: "first", after: null, value: "1" }]], held: [], isQuiet: true, back: ["room r1: Second"] });
  });

  test("a first text beside an edited one does not win, and gets its reactions", async () => {
    const start = (life: Life, ...changes: ReadonlyArray<Change>) => life.takes(batch([concealed("one", "withheld", { by: "ada" }), said("uno", "First")]), joined("message", "one", "uno"), batch(changes));
    const outcome = await inOneLife((life) => Effect.andThen(start(life, edited("one", "Second"), said("one", "First")), life.held));
    const reaction = await inOneLife((life) =>
      Effect.gen(function* () {
        yield* start(life, reacted("uno", "ada", "+"));
        yield* life.asks("q1");
        yield* life.answers("q1", page([text("one", "First")]));
        return yield* life.held;
      }),
    );
    expect({ outcome, reaction }).toEqual({ outcome: ["one@garden withheld", 'uno@garden "Second"'], reaction: ['one@garden "First" ada+', 'uno@garden "First" ada+'] });
  });

  test("gives one hint after the outer commit, and none when it is taken back", async () => {
    const outcome = await inOneLife((life) =>
      Effect.gen(function* () {
        yield* refusalOf(life.mirror.atomically(Effect.andThen(life.live(said("one", "First")), Effect.fail("taken back"))));
        const back = { held: yield* life.held, hints: [...life.hints] };
        yield* life.mirror.atomically(life.live(said("two", "Second")));
        return { back, held: yield* life.held, hints: life.hints };
      }),
    );
    expect(outcome).toEqual({ back: { held: [], hints: [] }, held: ['two@garden "Second"'], hints: [1] });
  });

  test("leaves every table as it was when the disk is full", async () => {
    const outcome = await inOneLife((life) =>
      Effect.gen(function* () {
        yield* life.takes(batch([said("one", "First")], { checkpoint: step(null, "1") }));
        const before = yield* life.tables;
        const [pages] = yield* life.sql.unsafe<{ readonly page_count: number }>("PRAGMA page_count");
        yield* life.sql.unsafe(`PRAGMA max_page_count = ${pages?.page_count ?? 1}`);
        const changes = [emptied("ThreadCleared", "garden", { last: "10:00" }), edited("ghost", "Lost", { occurrence: "e1" }), said("two", "Second ".repeat(100_000), { sent: "10:10" })];
        const refusal = yield* life.refusal(batch(changes, { checkpoint: step("1", "2") }));
        return { refusal, isSame: Bun.deepEquals(before, yield* life.tables) };
      }),
    );
    expect(outcome).toEqual({ refusal: "store", isSame: true });
  });

  test("leaves every table as it was when somebody else moved the checkpoint", async () => {
    const outcome = await inOneLife(
      (life) =>
        Effect.gen(function* () {
          yield* life.takes(batch([said("one", "First")]));
          const before = yield* life.tables;
          const refusal = yield* life.refusal(batch([edited("ghost", "Lost", { occurrence: "e1" }), said("two", "Second")], { checkpoint: step(null, "1") }));
          return { refusal, isSame: Bun.deepEquals(before, yield* life.tables) };
        }),
      { around: (mirror, sql) => ({ ...mirror, commit: (given) => (given.checkpoint === undefined ? mirror.commit(given) : Effect.andThen(sql`INSERT INTO change_checkpoint (source, scope, epoch, token) VALUES ('bridge', 'all', 'first', '9')`, mirror.commit(given))) }) },
    );
    expect(outcome).toEqual({ refusal: "batch", isSame: true });
  });

  test("of two changes that share a checkpoint the first one leaves the saved one, and the replay brings both once", async () => {
    const [a, b] = [said("a", "A", { occurrence: "a" }), said("b", "B", { occurrence: "b" })];
    const outcome = await onStore((starts) =>
      Effect.gen(function* () {
        const first = yield* starts((life) => Effect.andThen(life.takes(batch([], { checkpoint: step(null, "16") }), batch([a])), life.checkpoints));
        return yield* starts((life) => Effect.andThen(life.takes(batch([a, b], { source: "repair", checkpoint: step("16", "17") })), Effect.map(Effect.all([life.held, life.occurrences, life.checkpoints]), (end) => ({ first, end }))));
      }),
    );
    expect(outcome).toEqual({ first: ["all first 16"], end: [['a@garden "A"', 'b@garden "B"'], ['a a@garden "A"', 'b b@garden "B"'], ["all first 17"]] });
  });

  test("a known edit that comes again live leaves the newer text, and the change behind it counts", async () => {
    const held = await inOneLife((life) =>
      Effect.andThen(
        Effect.andThen(life.live(said("one", "a"), edited("one", "b", { occurrence: "e1" }), edited("one", "c", { occurrence: "e2" })), life.live(edited("one", "b", { occurrence: "e1" }), reacted("one", "ada", "+"))),
        life.held,
      ),
    );
    expect(held).toEqual(['one@garden "c" ada+']);
  });

  const [a, b, c] = [said("one", "a"), edited("one", "b", { occurrence: "e1" }), edited("one", "c", { occurrence: "e2" })];
  for (const [name, arrived] of [
    ["all of them", [a, b, c]],
    ["the first and the last", [a, c]],
  ] as const)
    test(`a repair of three texts ends with the last one when ${name} had arrived`, async () => {
      const held = await inOneLife((life) => Effect.andThen(life.takes(batch(arrived), batch([a, b, c], { source: "repair" })), life.held));
      expect(held).toEqual(['one@garden "c"']);
    });

  test("a repair that stopped behind an older text ends with the last one when it runs again, and a page brings a newer one", async () => {
    const repair = batch([a, b, c], { source: "repair" });
    const outcome = await onStore((starts) =>
      Effect.gen(function* () {
        let parts = 0;
        const stops = { partSize: 1, betweenParts: Effect.suspend(() => ((parts += 1) === 2 ? Effect.die(new Error("the store closed")) : Effect.void)) };
        yield* starts((life) => life.live(a, b, c));
        const stopped = yield* starts((life) => Effect.andThen(refusalOf(life.takes(repair)), life.held), stops);
        return yield* starts((life) =>
          Effect.gen(function* () {
            yield* life.takes(repair);
            const again = yield* life.held;
            yield* life.asks("q1");
            yield* life.answers("q1", page([text("one", "d")]));
            yield* life.live(b);
            return { stopped, again, end: yield* life.held };
          }),
        );
      }),
    );
    expect(outcome).toEqual({ stopped: ['one@garden "b"'], again: ['one@garden "c"'], end: ['one@garden "d"'] });
  });

  for (const isTimed of [true, false])
    test(`a repair ${isTimed ? "" : "without times "}brings back no row and no chat that is gone`, async () => {
      const when = (time: string, occurrence: string) => ({ occurrence, ...(isTimed ? { at: time } : {}) });
      const outcome = await inOneLife((life) =>
        Effect.gen(function* () {
          const gone = [rowGone("r1", when("10:05", "x1")), emptied("ThreadDeleted", "garden", { last: "10:05", ...when("10:05", "x2") })];
          yield* life.live(...gone);
          yield* life.takes(batch([row("r1", "Violet harbour", when("10:00", "x3")), chat("garden", "Violet harbour", when("10:00", "x4")), ...gone], { source: "repair" }));
          return { held: yield* life.held, columns: yield* life.columns("Violet harbour"), lost: yield* life.lost };
        }),
      );
      expect(outcome).toEqual({ held: [], columns: [], lost: isTimed ? [] : [`${mirrorScope("room")} room`, `${mirrorScope("thread")} thread`] });
    });

  test("a change that finds nothing takes no number, and counts once a repair finds its message", async () => {
    const outcome = await inOneLife((life) =>
      Effect.gen(function* () {
        const late = edited("ghost", "Changed", { at: "10:02", occurrence: "e1" });
        const nothing = [late, edited("two", "Older", { at: "10:05", occurrence: "e2" }), deleted("three", { occurrence: "d3" })];
        yield* life.live(said("two", "Second"), edited("two", "Newer", { at: "10:10" }));
        const before = yield* life.sequence;
        yield* life.live(...nothing);
        yield* life.live(...nothing);
        const between = { isQuiet: before === (yield* life.sequence), left: yield* life.left, occurrences: yield* life.occurrences };
        yield* life.live(said("ghost", "First"));
        yield* life.takes(batch([late], { source: "repair" }));
        return { between, held: yield* life.held, left: yield* life.left, occurrences: yield* life.occurrences };
      }),
    );
    expect(outcome).toEqual({
      between: { isQuiet: true, left: ["d3", "e1", "e2"], occurrences: [] },
      held: ['ghost@garden "Changed"', 'two@garden "Newer"'],
      left: ["d3", "e2"],
      occurrences: ['e1 ghost@garden "Changed"'],
    });
  });

  const removals: ReadonlyArray<readonly [string, (occurrence?: string) => Change]> = [
    ["a row", (occurrence) => rowGone("r1", occurrence === undefined ? {} : { occurrence })],
    ["a chat", (occurrence) => emptied("ThreadDeleted", "yard", { last: "10:00", ...(occurrence === undefined ? {} : { occurrence }) })],
    ["a reaction", (occurrence) => unreacted("one", "ada", "+", occurrence === undefined ? {} : { occurrence })],
  ];
  for (const [name, removal] of removals)
    test(`the removal of ${name} that nothing proves is refused with the whole batch`, async () => {
      const outcome = await inOneLife((life) =>
        Effect.gen(function* () {
          const before = yield* life.tables;
          const refusal = yield* life.refusal(batch([said("one", "First"), removal()]));
          const isSame = Bun.deepEquals(before, yield* life.tables);
          const proven = [yield* life.refusal(batch([said("one", "First"), removal("x1")])), yield* life.refusal(batch([said("two", "Second"), removal()], { checkpoint: step(null, "1") }))];
          return { refusal, isSame, proven, held: yield* life.held };
        }),
      );
      expect(outcome).toEqual({ refusal: "batch", isSame: true, proven: [undefined, undefined], held: ['one@garden "First"', 'two@garden "Second"'] });
    });

  test("one change of several rows is known once, by the row that says what happened", async () => {
    const outcome = await inOneLife((life) =>
      Effect.gen(function* () {
        const changes = [
          concealed("one", "view_once", { occurrence: "x1" }),
          deleted("two", { occurrence: "x2" }),
          emptied("ThreadDeleted", "yard", { last: "10:00", at: "10:00", occurrence: "x3" }),
          emptied("ThreadDeleted", "attic", { last: "10:00", at: "10:00", occurrence: "x4" }),
          emptied("ThreadCleared", "cellar", { last: "10:00", occurrence: "x5" }),
        ];
        yield* life.takes(joined("message", "two", "dos"));
        yield* life.live(said("one", "First"), said("two", "Second"), chat("yard", "Yard", { at: "09:00" }), said("three", "Third", { chat: "yard" }), said("four", "Fourth", { chat: "yard" }), said("five", "Fifth", { chat: "cellar" }));
        yield* life.live(...changes, ...changes);
        const before = yield* life.sequence;
        yield* life.live(...changes);
        return { held: yield* life.held, isQuiet: before === (yield* life.sequence), occurrences: (yield* life.occurrences).toSorted(), left: yield* life.left };
      }),
    );
    expect(outcome).toEqual({ held: ["one@garden view_once"], isQuiet: true, occurrences: ["x1 one@garden view_once", "x2 message removed", "x3 thread removed", "x4 thread removed", "x5 message removed"], left: [] });
  });
});

describe("a checkpoint of a bridge", () => {
  test("is judged by the place that is saved", async () => {
    const outcome = await inOneLife((life) =>
      Effect.gen(function* () {
        const sent = (id: string, checkpoint: ReturnType<typeof step>) =>
          Effect.gen(function* () {
            const refusal = yield* life.refusal(batch([said(id, id)], { checkpoint }));
            return [refusal ?? "taken", (yield* life.held).some((line) => line.startsWith(`${id}@`)), ...(yield* life.checkpoints)];
          });
        return [
          yield* sent("early", step("1", "2")),
          yield* sent("first", step(null, "1")),
          yield* sent("next", step("1", "2")),
          yield* sent("again", step("1", "2")),
          yield* sent("skipped", step("7", "8")),
          yield* sent("empty", step(null, "8")),
          yield* sent("foreign", step("2", "3", { epoch: "second" })),
          yield* sent("renumbered", renumbered("1")),
        ].concat([yield* life.lost]);
      }),
    );
    expect(outcome).toEqual([
      ["batch", false],
      ["taken", true, "all first 1"],
      ["taken", true, "all first 2"],
      ["taken", false, "all first 2"],
      ["batch", false, "all first 2"],
      ["batch", false, "all first 2"],
      ["batch", false, "all first 2"],
      ["taken", true, "all second 1"],
      [`${everything} second 2-?`],
    ]);
  });

  test("a mailbox that counts anew leaves the gap of the bridge and one from the old checkpoint", async () => {
    const events = (await caseNamed("email/cases.json", "mailbox-renumbered", invented)).flatMap((event): ReadonlyArray<BridgeNews> => (event._tag === "Page" || event._tag === "Health" ? [] : [event]));
    const last = events.at(-1);
    if (last?._tag !== "Batch") throw new Error("the case ends with a batch");
    const outcome = await inOneLife((life) => Effect.andThen(life.takes(...events.slice(0, -1), batch(last.changes, { checkpoint: step(null, "2", { epoch: "second", scope: "events" }) })), Effect.all([life.lost, life.checkpoints])), {
      account: { ...account, capabilities: { ...account.capabilities, deliveries: [{ scope: "account", changeKinds: ["MessageCreated"], delivery: "checkpointed" }] } },
    });
    expect(outcome).toEqual([["everywhere message", "everywhere message second 1-?"], ["events second 2"]]);
  });

  test.each([
    ["in the same millisecond", 0],
    ["an hour apart", 3_600_000],
  ])("two scopes that stood at the same place and count anew %s leave a gap each, and a reader behind the first one meets the second", async (_, pause) => {
    const outcome = await inOneLife((life) =>
      Effect.gen(function* () {
        const places = ["chats", "people"] as const;
        yield* life.takes(...places.map((scope) => batch([], { checkpoint: step(null, "1", { scope }) })));
        const seen: Array<number> = [];
        for (const scope of places) {
          yield* TestClock.adjust(pause);
          const after = (yield* life.sequence) ?? 0;
          yield* life.takes(batch([], { checkpoint: step(null, "1", { scope, epoch: "second" }) }));
          seen.push((yield* newsAfter(life.read, { after, limit: 50 })).items.filter(({ _tag }) => _tag === "gap").length);
        }
        return { seen, lost: yield* life.lost, checkpoints: yield* life.checkpoints };
      }),
    );
    const lost = `${everything} second 1-?`;
    expect(outcome).toEqual({ seen: [1, 1], lost: [lost, lost], checkpoints: ["chats second 1", "people second 1"] });
  });

  test("a new count in parts ends what was proven as complete with its first part", async () => {
    const outcome = await onStore((starts) =>
      Effect.gen(function* () {
        yield* starts((life) =>
          Effect.gen(function* () {
            yield* life.takes(batch([], { checkpoint: step(null, "5") }));
            yield* life.asks("q1");
            yield* life.answers("q1", page([text("one", "First", { sent: "10:10" })], { since: "10:00", until: "10:59" }));
          }),
        );
        const stopped = yield* starts((life) => Effect.gen(function* () {
          const before = (yield* life.ranges).length;
          const refusal = yield* refusalOf(life.takes(batch(many(1_200), { checkpoint: renumbered("1") })));
          return { before, refusal, after: yield* life.ranges };
        }), closes);
        return stopped;
      }),
    );
    expect(outcome).toEqual({ before: 1, refusal: "store", after: [] });
  });

  test("a new count without a word of the bridge is a gap, beside the one of a broken row", async () => {
    const outcome = await inOneLife((life) =>
      Effect.andThen(
        life.takes(batch([], { checkpoint: step(null, "1") }), batch([decodeChange({ _tag: "RowObserved", entity: "person", key: "ada", row: { name: "Ada" } })], { checkpoint: renumbered("1") })),
        Effect.all([life.held, life.lost]),
      ),
    );
    expect(outcome).toEqual([[], ["everywhere room", `${everything} second 1-?`]]);
  });

  test("one change under two scopes with the same place is one row and two checkpoints", async () => {
    const outcome = await inOneLife((life) =>
      Effect.andThen(Effect.forEach(["one", "two"], (scope) => life.takes(batch([said("one", "First", { occurrence: "x1" })], { checkpoint: step(null, "17", { scope }) }))), Effect.all([life.checkpoints, life.occurrences])),
    );
    expect(outcome).toEqual([["one first 17", "two first 17"], ['x1 one@garden "First"']]);
  });

  test("the last change of a row wins over every scope and a clock that goes back", async () => {
    const held = await inOneLife((life) =>
      Effect.gen(function* () {
        const [one, two] = [
          { scope: "one", epoch: "late" },
          { scope: "two", epoch: "early" },
        ];
        const seen: Array<ReadonlyArray<string>> = [];
        const events = [
          batch([row("r1", "First")], { checkpoint: step(null, "1", one) }),
          batch([row("r1", "Second")], { checkpoint: step(null, "1", two) }),
          batch([row("r1", "Third")]),
          batch([row("r1", "Fourth")], { checkpoint: step("1", "2", one) }),
        ];
        for (const [at, event] of events.entries()) {
          yield* TestClock.setTime(millis(now) - at * 3_600_000);
          yield* life.takes(event);
          seen.push(yield* life.held);
        }
        return seen;
      }),
    );
    expect(held).toEqual([["room r1: First"], ["room r1: Second"], ["room r1: Third"], ["room r1: Fourth"]]);
  });

  test("a chat and a row that were gone are back after a new count", async () => {
    const held = await inOneLife((life) =>
      Effect.gen(function* () {
        yield* life.takes(batch([chat("garden", "Garden"), row("r1", "Room"), emptied("ThreadDeleted", "garden", { last: "10:00" }), rowGone("r1")], { checkpoint: step(null, "5") }));
        yield* life.takes(batch([chat("garden", "Garden again"), row("r1", "Room again")], { checkpoint: renumbered("1") }));
        return yield* life.held;
      }),
    );
    expect(held).toEqual(["room r1: Room again", "thread garden: Garden again"]);
  });

  test("a row that goes twice counts each change and stays away from an older text", async () => {
    const outcome = await inOneLife((life) =>
      Effect.gen(function* () {
        const numbers: Array<unknown> = [];
        const first = row("r1", "Violet harbour", { occurrence: "x1" });
        for (const change of [first, rowGone("r1", { occurrence: "x2" }), row("r1", "Second", { occurrence: "x3" }), rowGone("r1", { occurrence: "x4" })]) {
          yield* life.live(change);
          numbers.push(...(yield* life.sql`SELECT source_epoch AS epoch, source_revision AS number FROM entity WHERE kind = 'room'`));
        }
        yield* life.takes(batch([first], { source: "repair" }));
        return { numbers, held: yield* life.held, columns: yield* life.columns("Violet harbour") };
      }),
    );
    expect(outcome).toEqual({ numbers: [1, 2, 3, 4].map((number) => ({ epoch: "bridge", number })), held: [], columns: [] });
  });

  test("a new count in 1,200 changes keeps the old checkpoint until the last part, and its gap comes with the new one", async () => {
    const count = batch(many(1_200), { checkpoint: renumbered("1") });
    const outcome = await onStore((starts) =>
      Effect.gen(function* () {
        yield* starts((life) => life.takes(batch([], { checkpoint: step(null, "5") })));
        const stopped = yield* starts((life) => Effect.andThen(refusalOf(life.takes(count)), Effect.all([life.lost, life.checkpoints, Effect.map(life.held, (held) => held.length)])), closes);
        const again = yield* starts((life) => Effect.andThen(Effect.andThen(TestClock.adjust(1_000), life.takes(count)), Effect.all([life.lost, life.checkpoints, Effect.map(life.held, (held) => held.length)])));
        return { stopped, again };
      }),
    );
    const whole = await inOneLife((life) => Effect.andThen(life.takes(batch([], { checkpoint: step(null, "5") }), count), Effect.all([life.lost, life.checkpoints])));
    const lost = `${everything} second 5-?`;
    expect({ outcome, whole }).toEqual({ outcome: { stopped: [[], ["all first 5"], 125], again: [[lost], ["all second 1"], 1_200] }, whole: [[lost], ["all second 1"]] });
  });

  test("a read that arrives with 12,367 changes answers before their third part", async () => {
    const outcome = await onStore((starts) =>
      Effect.gen(function* () {
        const begun = yield* Deferred.make<void>();
        return yield* starts(
          (life) =>
            Effect.gen(function* () {
              const reading = yield* Effect.forkChild(Effect.andThen(Deferred.await(begun), life.sql<{ readonly saved: number }>`SELECT count(*) AS saved FROM entity`));
              yield* life.takes(batch(many(12_367), { checkpoint: step(null, "1") }));
              const [seen] = yield* Fiber.join(reading);
              return { isEarly: (seen?.saved ?? 0) <= 1_000, saved: (yield* life.held).length, checkpoints: yield* life.checkpoints };
            }),
          { around: (mirror) => ({ ...mirror, atomically: (work) => Effect.andThen(Deferred.succeed(begun, undefined), mirror.atomically(work)) }) },
        );
      }),
    );
    expect(outcome).toEqual({ isEarly: true, saved: 12_367, checkpoints: ["all first 1"] });
  });

  for (const isRange of [true, false])
    test(`a replay that is exhausted ${isRange ? "between two places" : "without places"} is a gap and proves nothing`, async () => {
      const outcome = await inOneLife((life) => Effect.andThen(life.takes(gap(isRange ? { range: { from: "5", to: "6" } } : {})), Effect.all([life.lost, life.ranges, life.covers("garden", "10:00", "11:00")])));
      expect(outcome).toEqual([[isRange ? "everywhere message 5-6" : "everywhere message"], [], false]);
    });
});

describe("a worker that was replaced", () => {
  const waits: ReadonlyArray<readonly [string, (life: Life, isCurrent: () => boolean) => Effect.Effect<unknown, unknown>]> = [
    ["an event", (life, isCurrent) => life.intake.takes(batch([said("one", "First")]), isCurrent)],
    ["a page", (life, isCurrent) => life.intake.answers(question("q1"), page([text("one", "First")]), isCurrent)],
    ["a question", (life, isCurrent) => life.intake.asks(question("q2"), isCurrent)],
  ];
  for (const [name, work] of waits)
    test(`writes nothing of ${name} that waited for the store`, async () => {
      const outcome = await inOneLife((life) =>
        Effect.gen(function* () {
          yield* life.asks("q1");
          const before = yield* life.tables;
          const [held, free] = [yield* Deferred.make<void>(), yield* Deferred.make<void>()];
          let isCurrent = true;
          const holder = yield* Effect.forkChild(life.mirror.atomically(Effect.andThen(Deferred.succeed(held, undefined), Deferred.await(free))));
          yield* Deferred.await(held);
          const waiting = yield* Effect.forkChild(refusalOf(work(life, () => isCurrent)));
          yield* Effect.yieldNow;
          yield* Effect.yieldNow;
          isCurrent = false;
          yield* Deferred.succeed(free, undefined);
          yield* Fiber.join(holder);
          return { refusal: yield* Fiber.join(waiting), isSame: Bun.deepEquals(before, yield* life.tables) };
        }),
      );
      expect(outcome).toEqual({ refusal: "replaced", isSame: true });
    });

  test("writes nothing more of a batch after the part that it is in", async () => {
    let isCurrent = true;
    const outcome = await inOneLife(
      (life) =>
        Effect.gen(function* () {
          const refusal = yield* refusalOf(life.intake.takes(batch(many(300), { checkpoint: step(null, "1") }), () => isCurrent));
          return { refusal, held: (yield* life.held).length, checkpoints: yield* life.checkpoints };
        }),
      { partSize: 100, betweenParts: Effect.sync(() => void (isCurrent = false)) },
    );
    expect(outcome).toEqual({ refusal: "replaced", held: 100, checkpoints: [] });
  });
});

test("no log has a text or an id of a change that is refused or left out", async () => {
  const lines: Array<string> = [];
  const logger = Logger.make((entry) => lines.push(`${Bun.inspect(entry.message)} ${String(entry.cause)}`));
  const refusals = await inOneLife((life) =>
    Effect.gen(function* () {
      yield* life.takes(batch([said("violet-1", "Violet harbour"), said("violet-1", "Violet harbour", { chat: "yard" })]), joined("message", "violet-1", "violet-2"));
      return [
        yield* life.refusal(batch([said("violet-3", "Violet harbour")], { checkpoint: step("violet-4", "violet-5") })),
        yield* life.refusal(batch([decodeChange({ _tag: "RowObserved", entity: "person", key: "violet-6", row: { name: "Violet harbour" } }), deleted("violet-2")])),
      ];
    }).pipe(Effect.provide(Logger.layer([logger]))),
  );
  expect({ refusals, lines: lines.filter((line) => /violet/i.test(line)) }).toEqual({ refusals: ["batch", undefined], lines: [] });
});
