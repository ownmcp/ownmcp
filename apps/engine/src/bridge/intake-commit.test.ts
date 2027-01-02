import { describe, expect, test } from "bun:test";
import type { Change } from "@ownmcp.dev/bridge-sdk/connect";
import { OccurrenceId } from "@ownmcp.dev/bridge-sdk/identity";
import type { Message } from "@ownmcp.dev/bridge-sdk/message";
import { mirrorScope } from "@ownmcp.dev/core/mirror-pages";
import { entities } from "@ownmcp.dev/mirror/changelog";
import { makeIntakeStore, messageEntity, messageScope } from "@ownmcp.dev/mirror/intake";
import { DateTime, Effect, Fiber, Logger } from "effect";
import { TestClock } from "effect/testing";
import { newsOf as toldBy } from "../../../../packages/mirror/test/changelog-support.ts";
import { carrier } from "../../../../packages/mirror/test/support.ts";
import { caseNamed } from "../../test/bridge/case-events.ts";
import { account as invented, address, at, chat, concealed, created, deleted, edited, emptied, hidden, said, text } from "../../test/bridge/changes.ts";
import { batch, inOneLife, joined, type Life, news, now, onStore, page, question, refusalOf, step } from "../../test/bridge/intake-desk.ts";
import type { BridgeNews } from "./intake-commit.ts";

const garden = messageScope("garden");

const idsOf = (rows: ReadonlyArray<{ readonly id: string }>) => rows.map(({ id }) => id).toSorted();

const closes = { betweenParts: Effect.die(new Error("the store closed")) };

const many = (count: number, { chat: thread = "garden", from = 0 }: { readonly chat?: string; readonly from?: number } = {}) =>
  Array.from({ length: count }, (_, index) => said(`n${from + index}`, `Number ${from + index}`, { chat: thread, sent: "09:00" }));

const pending = { _tag: "Pending", request: question("q1").id } as const;

const newsOf = async (file: string, id: string): Promise<ReadonlyArray<BridgeNews>> =>
  (await caseNamed(file, id, invented)).flatMap((event) => (event._tag === "Page" || event._tag === "Health" ? [] : [event]));

describe("what a person deleted", () => {
  const ways: ReadonlyArray<readonly [string, ReadonlyArray<BridgeNews>]> = [
    ["a deletion with its chat", [batch([deleted("one")])]],
    ["a deletion without a chat", [batch([deleted("one", { isChatNamed: false })])]],
    ["a deletion under the other id of the message", [joined("message", "one", "uno"), batch([deleted("uno")])]],
    ["the deletion of its chat", [batch([emptied("ThreadDeleted", "garden", { last: "10:00", occurrence: "d1" })])]],
  ];
  const arrivals: ReadonlyArray<readonly [string, (life: Life, message: Message) => Effect.Effect<ReadonlyArray<string>, unknown>]> = [
    ["a page brings the message", (life, message) => life.answers("q1", page([message]))],
    ["the message comes as a later event of the question", (life, message) => Effect.andThen(life.answers("q1", pending), Effect.as(life.takes(batch([created(message)], { source: "history", request: "q1" })), []))],
    ["the message arrives live", (life, message) => Effect.as(life.live(created(message)), [])],
  ];
  for (const [way, deletion] of ways)
    for (const [arrival, arrives] of arrivals)
      test(`stays away when ${way} overtakes it, and ${arrival}`, async () => {
        const outcome = await inOneLife((life) =>
          Effect.gen(function* () {
            yield* life.asks("q1");
            yield* life.takes(...deletion);
            const shown = yield* arrives(life, text("one", "Violet harbour"));
            return { shown, held: yield* life.held, columns: yield* life.columns("Violet harbour") };
          }),
        );
        expect(outcome).toEqual({ shown: [], held: [], columns: [] });
      });

  for (const tag of ["ThreadCleared", "ThreadDeleted"] as const)
    for (const [bound, given] of [["the last message", { last: "10:05" }], ["the time of the change", { at: "10:05" }]] as const)
      test(`${tag === "ThreadCleared" ? "an emptied" : "a deleted"} chat up to ${bound} keeps a later message when the change comes again`, async () => {
        const outcome = await inOneLife((life) =>
          Effect.gen(function* () {
            const deletion = emptied(tag, "garden", given);
            yield* life.live(chat("garden", "Garden", { at: "09:00" }), said("one", "First"), said("two", "Second", { sent: "10:05" }));
            yield* life.takes(batch([deletion], { checkpoint: step(null, "1") }));
            const after = yield* life.held;
            yield* life.live(said("three", "Third", { sent: "10:06" }), chat("garden", "Garden again", { at: "10:06" }));
            yield* life.takes(batch([deletion], { checkpoint: bound === "the last message" ? step(null, "1") : step("1", "2") }));
            return { after, end: yield* life.held };
          }),
        );
        expect(outcome).toEqual({ after: tag === "ThreadCleared" ? ["thread garden: Garden"] : [], end: ["thread garden: Garden again", 'three@garden "Third"'] });
      });

  test("a deleted chat that came back stays when its deletion comes again", async () => {
    const held = await inOneLife((life) =>
      Effect.gen(function* () {
        const deletion = emptied("ThreadDeleted", "garden", { at: "10:05" });
        yield* life.takes(batch([chat("garden", "Garden", { at: "10:00" }), deletion], { checkpoint: step(null, "1") }));
        yield* life.live(chat("garden", "Garden again", { at: "10:10" }));
        yield* life.takes(batch([deletion], { checkpoint: step("1", "2") }));
        return yield* life.held;
      }),
    );
    expect(held).toEqual(["thread garden: Garden again"]);
  });

  for (const source of ["live", "repair"] as const)
    test(`an older name of a deleted chat stays away when it comes ${source === "live" ? "late" : "from a repair"}`, async () => {
      const outcome = await inOneLife((life) =>
        Effect.gen(function* () {
          yield* life.takes(batch([chat("garden", "Garden", { at: "10:00" }), emptied("ThreadDeleted", "garden", { at: "10:05" })], { checkpoint: step(null, "1") }));
          yield* life.takes(batch([chat("garden", "Violet harbour", { at: "10:01" })], { source }));
          return { held: yield* life.held, columns: yield* life.columns("Violet harbour") };
        }),
      );
      expect(outcome).toEqual({ held: [], columns: [] });
    });

  for (const order of ["behind", "before"] as const)
    test(`a chat deleted ${order} the alias of its two ids is found under neither of them`, async () => {
      const held = await inOneLife((life) =>
        Effect.gen(function* () {
          const [same, deletion] = [joined("thread", "garden", "yard"), batch([emptied("ThreadDeleted", "garden", { at: "10:05", occurrence: "d1" })])];
          yield* life.live(chat("garden", "Violet harbour", { at: "10:00" }), chat("yard", "Violet harbour", { at: "10:00" }));
          yield* life.takes(...(order === "behind" ? [same, deletion] : [deletion, same]));
          return yield* life.held;
        }),
      );
      expect(held).toEqual([]);
    });

  test("a chat emptied up to its stars, or deleted without a time, keeps everything and says that changes are missing", async () => {
    const outcome = await inOneLife((life) =>
      Effect.gen(function* () {
        yield* life.live(chat("garden", "Garden"), said("one", "First"));
        yield* life.live(emptied("ThreadCleared", "garden", { last: "10:30", keepsStarred: true }));
        const stars = yield* life.lost;
        yield* life.live(emptied("ThreadDeleted", "garden", { occurrence: "d1" }));
        return { held: yield* life.held, stars, lost: yield* life.lost };
      }),
    );
    expect(outcome).toEqual({ held: ['one@garden "First"', "thread garden: Garden"], stars: [`${garden} message`], lost: [`${garden} message`, `${mirrorScope("thread")} thread`] });
  });

  test("a deletion that keeps the stars leaves the next deletion of the chat unfinished until it is done", async () => {
    const held = await onStore((starts) =>
      Effect.gen(function* () {
        yield* starts((life) =>
          Effect.gen(function* () {
            yield* life.live(emptied("ThreadCleared", "garden", { last: "08:00" }), ...many(600));
            yield* life.live(emptied("ThreadCleared", "garden", { last: "11:00", keepsStarred: true }));
          }),
        );
        yield* starts((life) => refusalOf(life.live(emptied("ThreadCleared", "garden", { last: "10:00" }))), closes);
        return yield* starts((life) => life.held);
      }),
    );
    expect(held).toEqual([]);
  });

  test("a deletion of 1,200 messages goes on at the next start after the store closed behind its first part", async () => {
    const outcome = await onStore((starts) =>
      Effect.gen(function* () {
        yield* starts((life) => life.live(chat("garden", "Garden", { at: "09:00" }), ...many(1_200), said("later", "Later", { sent: "10:30" })));
        const [refusal, between] = yield* starts(
          (life) => Effect.all([refusalOf(life.live(emptied("ThreadDeleted", "garden", { at: "10:00", occurrence: "d1" }))), life.held]),
          closes,
        );
        return { refusal, between: between.length, held: yield* starts((life) => life.held) };
      }),
    );
    expect(outcome).toEqual({ refusal: "store", between: 1_076, held: ['later@garden "Later"'] });
  });

  const shownIn = ({ mirror, read }: Pick<Life, "mirror" | "read">) =>
    Effect.gen(function* () {
      const found = yield* mirror.candidates(yield* mirror.active, { needle: "Violet", scopes: ["garden", "yard"].map(messageScope), after: 0, limit: 5_000 });
      const { items } = yield* entities(read, { limit: 5_000 });
      return { found: idsOf(found.rows), listed: idsOf(items.filter(({ kind, removed }) => kind === "message" && !removed)) };
    });

  const violet = (count: number, chat: string) => many(count, { chat }).map((change) => (change._tag === "MessageCreated" && change.message.contentState === "normal" ? { ...change, message: { ...change.message, text: `Violet ${change.message.text}` } } : change));

  for (const { name, before, deletion } of [
    { name: "a deleted chat", before: violet(1_200, "garden"), deletion: batch([emptied("ThreadDeleted", "garden", { at: "10:00", occurrence: "d1" })]) },
    { name: "a chat of eight messages", before: violet(8, "garden"), deletion: batch([emptied("ThreadDeleted", "garden", { at: "10:00", occurrence: "d1" })]) },
    { name: "the second id of a deleted chat", before: [...violet(1_200, "yard"), emptied("ThreadCleared", "garden", { last: "10:00" })], deletion: joined("thread", "garden", "yard") },
  ])
    test(`${name} gives none of its messages between two parts, nor after a restart there`, async () => {
      const later = [said("later", "Violet later", { sent: "10:30" }), said("last", "Violet last", { chat: "yard", sent: "10:30" })];
      const outcome = await onStore((starts) =>
        Effect.gen(function* () {
          const seen: Array<unknown> = [];
          let look: Effect.Effect<unknown, unknown> = Effect.void;
          const stops = Effect.suspend(() => Effect.andThen(Effect.orDie(Effect.map(look, (shown) => seen.push(shown))), Effect.die(new Error("the store closed"))));
          yield* starts((life) => life.live(...before, ...later));
          const refusal = yield* starts(
            (life) => {
              look = shownIn(life);
              return refusalOf(life.takes(deletion));
            },
            { betweenParts: stops },
          );
          const again = yield* starts((life) => Effect.flatMap(life.mirror.settled, () => shownIn(life)));
          return { refusal, seen, again };
        }),
      );
      const only = ['["last","yard"]', '["later","garden"]'];
      expect(outcome).toEqual({ refusal: "store", seen: [{ found: only, listed: only }], again: { found: only, listed: only } });
    });

  for (const [count, parts] of [[2, 1], [3, 2], [8, 4], [40, 1]] as const)
    test(`${count} edits of one batch are saved in ${parts === 1 ? "one part" : `${parts} parts`}, and new messages beside them add none`, async () => {
      const outcome = await onStore((starts) =>
        Effect.gen(function* () {
          let between = 0;
          yield* starts((life) => life.live(...many(count)));
          const held = yield* starts((life) => Effect.andThen(life.live(...many(count).map((_, at) => edited(`n${at}`, `Edit ${at}`)), ...many(20, { from: 100 })), life.held), { betweenParts: Effect.sync(() => void (between += 1)) });
          return { parts: between + 1, edits: held.filter((line) => line.includes('"Edit ')).length, all: held.length };
        }),
      );
      expect(outcome).toEqual({ parts, edits: count, all: count + 20 });
    });

  const numbered = (changes: ReadonlyArray<Change>) => changes.map((change, index) => (index % 2 === 0 ? { ...change, occurrence: OccurrenceId.make(`o${index}`) } : change));

  for (const [kind, checkpoint] of [
    ["goes on from the last one", step("1", "2")],
    ["starts a new epoch", step(null, "2", { epoch: "second" })],
  ] as const)
    test(`a batch that ${kind} and comes again after a stop behind any of its parts is saved once`, async () => {
      const news = batch(
        numbered([
          ...many(200, { from: 1_000 }),
          ...many(3).map((_, index) => edited(`n${index}`, `Edit ${index}`)),
          emptied("ThreadDeleted", "yard", { last: "10:00" }),
          ...many(150, { from: 2_000, chat: "hall" }),
          deleted("n9"),
        ]),
        { checkpoint },
      );
      const savedWith = (stopsAt: number) =>
        onStore((starts) =>
          Effect.gen(function* () {
            yield* starts((life) => life.takes(batch([...many(10), ...many(180, { from: 500, chat: "yard" })], { checkpoint: step(null, "1") })));
            let parts = 1;
            const seen: Array<ReadonlyArray<string>> = [];
            const stops = Effect.suspend(() => ((parts += 1) > stopsAt ? Effect.die(new Error("the store closed")) : Effect.void));
            const refusal = yield* starts((life) => Effect.tap(refusalOf(life.takes(news)), () => Effect.map(life.checkpoints, (saved) => seen.push(saved))), { betweenParts: stops });
            const again = yield* starts((life) =>
              Effect.gen(function* () {
                yield* TestClock.adjust(1_000);
                yield* life.takes(news);
                yield* life.takes(news);
                return { held: yield* life.held, lost: yield* life.lost, checkpoints: yield* life.checkpoints, occurrences: yield* life.occurrences, sequence: yield* life.sequence };
              }),
            );
            return { parts, refusal, seen: seen.flat(), again };
          }),
        );
      const whole = await savedWith(Number.POSITIVE_INFINITY);
      expect(whole.refusal).toBeUndefined();
      expect(whole.parts).toBeGreaterThan(4);
      expect(whole.again.held.length).toBe(9 + 200 + 150);
      expect(whole.again.lost.length).toBe(checkpoint.epoch === "second" ? 1 : 0);
      const stopped = await Promise.all(Array.from({ length: whole.parts - 1 }, (_, index) => savedWith(index + 1)));
      expect(stopped.map(({ refusal, seen, again }) => ({ refusal, seen, again }))).toEqual(stopped.map(() => ({ refusal: "store", seen: ["all first 1"], again: whole.again })));
    });

  const watching = () => {
    const read: Array<string> = [];
    const watched = { ...carrier, prepare: (...given: Parameters<typeof carrier.prepare>) => (read.push(given[1]), carrier.prepare(...given)) };
    return { read, watched };
  };

  test("a deletion of 1,200 messages that is done lets the next start read none of them, and an older message stays away", async () => {
    const { read, watched } = watching();
    const outcome = await onStore((starts) =>
      Effect.gen(function* () {
        yield* starts((life) => life.live(...many(1_200), emptied("ThreadCleared", "garden", { last: "10:00" })));
        read.length = 0;
        return yield* starts(
          (life) =>
            Effect.gen(function* () {
              const started = read.filter((statement) => statement.includes("$.timestamp"));
              yield* life.live(said("one", "Violet harbour", { sent: "09:30" }));
              yield* life.takes(batch([said("two", "Violet harbour", { sent: "09:30" })], { source: "history" }));
              return { started, held: yield* life.held };
            }),
          { carrier: watched },
        );
      }),
    );
    expect(outcome).toEqual({ started: [], held: [] });
  });

  for (const count of [0, 1])
    test(`a deletion of ${count === 0 ? "a chat without a message" : "one message"} is done at once, and the next start reads nothing of the chat`, async () => {
      const outcome = await onStore((starts) =>
        Effect.gen(function* () {
          const { read, watched } = watching();
          const left = yield* starts((life) => Effect.andThen(life.live(...many(count), emptied("ThreadCleared", "garden", { last: "10:00" })), makeIntakeStore(life.sql).unfinishedBounds));
          return { left, started: yield* starts(() => Effect.sync(() => read.filter((statement) => statement.includes("$.timestamp"))), { carrier: watched }) };
        }),
      );
      expect(outcome).toEqual({ left: [], started: [] });
    });

  test("a later deletion that arrives between two parts is done at the next start", async () => {
    const outcome = await onStore((starts) =>
      Effect.gen(function* () {
        let later = Effect.void;
        yield* starts(
          (life) =>
            Effect.gen(function* () {
              yield* life.live(...many(1_000), said("between", "Between", { sent: "10:30" }));
              later = Effect.orDie(makeIntakeStore(life.sql).keep([{ _tag: "MarkerSaved", marker: { kind: "thread", id: "garden", removedAt: null, isUnsure: false, through: DateTime.makeUnsafe(at("11:00")) } }]));
              yield* life.live(emptied("ThreadCleared", "garden", { last: "10:00" }));
              expect(yield* life.held).toEqual(['between@garden "Between"']);
            }),
          { betweenParts: Effect.suspend(() => later) },
        );
        return yield* starts((life) => life.held);
      }),
    );
    expect(outcome).toEqual([]);
  });

  test("a deleted chat that came back stays when its deletion arrives again after the store closed behind the first part", async () => {
    const held = await onStore((starts) =>
      Effect.gen(function* () {
        const deletion = { last: "10:00", occurrence: "d1" };
        yield* starts((life) => life.live(chat("garden", "Garden"), ...many(1_200)));
        yield* starts((life) => refusalOf(life.live(emptied("ThreadDeleted", "garden", deletion))), closes);
        return yield* starts((life) => Effect.andThen(life.live(chat("garden", "Garden again"), emptied("ThreadDeleted", "garden", deletion)), life.held));
      }),
    );
    expect(held).toEqual(["thread garden: Garden again"]);
  });

  test("one message in two envelopes goes with the deletion of one of them", async () => {
    const [one, two, same] = await newsOf("imessage/cases.json", "one-message-in-two-envelopes");
    const chatId = "iMessage;-;bo@example.com";
    const [first, second] = ["00000000-0000-4000-8000-000000000001", "00000000-0000-4000-8000-000000000002"];
    if (one === undefined || two === undefined || same === undefined) throw new Error("the case has three events");
    const outcome = await inOneLife((life) =>
      Effect.gen(function* () {
        yield* life.takes(same, one, two);
        const known = yield* life.held;
        yield* life.live(deleted(second, { chat: chatId }));
        return { known: known.length, held: yield* life.held };
      }),
    );
    const late = await inOneLife((life) =>
      Effect.gen(function* () {
        yield* life.takes(one, two, same);
        yield* life.live(edited(second, "Read this instead", { chat: chatId }));
        const changed = yield* life.held;
        yield* life.live(deleted(first, { chat: chatId }));
        return { changed, held: yield* life.held };
      }),
    );
    expect({ outcome, late }).toEqual({
      outcome: { known: 1, held: [] },
      late: { changed: [`${first}@${chatId} "Read this instead"`, `${second}@${chatId} "Read this instead"`], held: [] },
    });
  });

  const second = {
    message: { same: joined("message", "one", "uno"), other: said("uno", "Violet harbour") },
    chat: { same: joined("thread", "garden", "yard"), other: said("one", "Violet harbour", { chat: "yard" }) },
  };
  for (const [name, { same, other }] of Object.entries(second))
    for (const [way, change, left] of [
      ["is deleted", deleted("one"), []],
      ["can be seen once", concealed("one", "view_once"), ["one@garden view_once", name === "message" ? "uno@garden view_once" : "one@yard view_once"]],
    ] as const)
      test(`a text stays under no second id of the ${name} when the first one ${way} and the alias comes last`, async () => {
        const outcome = await inOneLife((life) =>
          Effect.gen(function* () {
            yield* life.live(said("one", "First"), change, other);
            yield* life.takes(same);
            return { held: yield* life.held, columns: yield* life.columns("Violet harbour") };
          }),
        );
        expect(outcome).toEqual({ held: [...left].toSorted(), columns: [] });
      });

  test("a deleted chat takes its messages and its name under a second id that is known last", async () => {
    const outcome = await inOneLife((life) =>
      Effect.gen(function* () {
        yield* life.live(emptied("ThreadDeleted", "garden", { at: "10:05", occurrence: "d1" }), said("one", "Violet harbour", { chat: "yard" }), chat("yard", "Violet harbour", { at: "10:00" }), said("two", "Second", { chat: "yard", sent: "10:10" }));
        yield* life.takes(joined("thread", "garden", "yard"));
        return { held: yield* life.held, columns: yield* life.columns("Violet harbour") };
      }),
    );
    expect(outcome).toEqual({ held: ['two@yard "Second"'], columns: [] });
  });

  test("the alias of two chats takes the messages of both up to the later of their deletions", async () => {
    const held = await inOneLife((life) =>
      Effect.gen(function* () {
        yield* life.live(emptied("ThreadCleared", "garden", { last: "10:05" }), emptied("ThreadCleared", "yard", { last: "10:15" }));
        yield* life.live(said("one", "First", { sent: "10:10" }), said("two", "Second", { sent: "10:20" }), said("three", "Third", { chat: "yard", sent: "10:20" }), said("four", "Fourth", { chat: "attic", sent: "10:10" }));
        yield* life.takes(joined("thread", "garden", "yard"));
        return yield* life.held;
      }),
    );
    expect(held).toEqual(['four@attic "Fourth"', 'three@yard "Third"', 'two@garden "Second"']);
  });

  const secondChat = [emptied("ThreadCleared", "garden", { last: "10:00" }), chat("yard", "Yard"), ...many(1_200, { chat: "yard" }), said("later", "Later", { chat: "yard", sent: "10:30" })];

  test("the alias of an emptied chat and one with 1,200 messages lets a read in before its last part", async () => {
    const outcome = await onStore((starts) =>
      Effect.gen(function* () {
        const seen: Array<number> = [];
        yield* starts((life) => life.live(...secondChat));
        return yield* starts(
          (life) =>
            Effect.gen(function* () {
              const reading = yield* Effect.forkChild(Effect.repeat(Effect.andThen(Effect.yieldNow, Effect.map(life.held, (held) => seen.push(held.length))), { times: 40 }));
              yield* life.takes(joined("thread", "garden", "yard"));
              yield* Fiber.interrupt(reading);
              return { isEarly: seen.some((count) => count > 2 && count < 1_202), held: yield* life.held, left: yield* makeIntakeStore(life.sql).unfinishedBounds };
            }),
        );
      }),
    );
    expect(outcome).toEqual({ isEarly: true, held: ['later@yard "Later"', "thread yard: Yard"], left: [] });
  });

  test("the alias of an emptied chat and one with 1,200 messages goes on at the next start after the store closed behind its first part", async () => {
    const outcome = await onStore((starts) =>
      Effect.gen(function* () {
        yield* starts((life) => life.live(...secondChat));
        const [refusal, between] = yield* starts((life) => Effect.all([refusalOf(life.takes(joined("thread", "garden", "yard"))), life.held]), closes);
        return { refusal, between: between.length, held: yield* starts((life) => life.held) };
      }),
    );
    expect(outcome).toEqual({ refusal: "store", between: 1_077, held: ['later@yard "Later"', "thread yard: Yard"] });
  });

  test("the alias of an emptied chat hides the messages of the other one when it fills its first part alone, and the next start takes them", async () => {
    const outcome = await onStore((starts) =>
      Effect.gen(function* () {
        yield* starts((life) => life.live(emptied("ThreadDeleted", "garden", { last: "10:00", occurrence: "d1" }), chat("yard", "Yard", { at: "09:00" }), ...violet(3, "yard"), said("later", "Violet later", { chat: "yard", sent: "10:30" })));
        const [refusal, between, shown] = yield* starts((life) => Effect.all([refusalOf(life.takes(joined("thread", "garden", "yard"))), life.held, shownIn(life)]), { ...closes, partSize: 1 });
        return { refusal, between: between.length, shown, held: yield* starts((life) => life.held) };
      }),
    );
    expect(outcome).toEqual({ refusal: "store", between: 4, shown: { found: [messageEntity("later", "yard")], listed: [messageEntity("later", "yard")] }, held: ['later@yard "Violet later"'] });
  });

  test("a chat that came back stays when a known alias comes again, and goes with a gap when the alias comes last", async () => {
    const [same, changes] = [joined("thread", "garden", "yard"), [chat("garden", "Garden", { at: "10:00" }), chat("yard", "Garden", { at: "10:00" })]];
    const deletion = emptied("ThreadDeleted", "garden", { at: "10:05", occurrence: "d1" });
    const known = await inOneLife((life) => Effect.andThen(life.takes(batch(changes), same, batch([deletion, chat("garden", "Garden again", { at: "10:10" })]), same), Effect.all([life.held, life.lost])));
    const late = await inOneLife((life) => Effect.andThen(life.takes(batch([deletion, chat("yard", "Garden again", { at: "10:10" })]), same), Effect.all([life.held, life.lost])));
    expect({ known, late }).toEqual({ known: [["thread garden: Garden again"], []], late: [[], [`${mirrorScope("thread")} thread`]] });
  });

  test("a fetched message and a page leave out what is deleted here and the text of one that can be seen once", async () => {
    const outcome = await inOneLife((life) =>
      Effect.gen(function* () {
        yield* life.live(said("one", "First"), said("two", "Second"), deleted("one"), concealed("two", "view_once"));
        yield* life.asks("q1");
        const fetched = yield* Effect.forEach([text("one", "First"), text("two", "Second"), text("three", "Third")], (message) => Effect.map(life.intake.shows(message), (shown) => shown && `${shown.id}`));
        return { fetched, page: yield* life.answers("q1", page([text("one", "First"), text("two", "Second"), hidden("four", "expiring")])) };
      }),
    );
    expect(outcome).toEqual({ fetched: [undefined, undefined, "three"], page: ["four expiring"] });
  });

  test("a page whose messages are all deleted here has no rows and keeps the place that it reached", async () => {
    const outcome = await inOneLife((life) =>
      Effect.gen(function* () {
        yield* life.live(said("one", "First"), deleted("one"));
        yield* life.asks("q1");
        const answer = yield* life.intake.answers(question("q1"), page([text("one", "First")], { reached: "p7", more: "yes" }), () => true);
        return { answer, questions: yield* life.questions };
      }),
    );
    expect(outcome).toEqual({ answer: page([], { reached: "p7", more: "yes" }), questions: ["q1 closed p7 yes"] });
  });

  test("a deletion without a chat finds the message by its id alone", async () => {
    const [first, second] = [await newsOf("telegram/cases.json", "deletion-without-a-chat"), await newsOf("telegram/cases.json", "deletion-in-a-channel")];
    const outcome = await Effect.runPromise(
      Effect.promise(async () => [
        await inOneLife((life) => Effect.andThen(life.takes(...first), life.held)),
        await inOneLife((life) => Effect.andThen(life.takes(...second), life.held)),
        await inOneLife((life) => Effect.andThen(life.live(said("5", "One"), said("5", "Two", { chat: "yard" }), deleted("5", { isChatNamed: false })), Effect.all([life.held, life.lost]))),
      ]),
    );
    expect(outcome).toEqual([[], ['5@2002 "The seeds have arrived"'], [['5@garden "One"', '5@yard "Two"'], ["everywhere message"]]]);
  });

  test("an id that means one message in two chats is seen as two, and the gap says so", async () => {
    const outcome = await inOneLife((life) =>
      Effect.gen(function* () {
        yield* life.live(said("old", "One"), said("old", "Two", { chat: "yard" }));
        yield* life.takes(joined("message", "old", "new"));
        yield* life.live(deleted("new"));
        return { held: yield* life.held, lost: yield* life.lost };
      }),
    );
    expect(outcome).toEqual({ held: ['old@garden "One"', 'old@yard "Two"'], lost: [`${garden} message`] });
  });

  test("a message that expires twice keeps its row without the text", async () => {
    const outcome = await inOneLife((life) =>
      Effect.gen(function* () {
        const expired = concealed("one", "expiring", { occurrence: "e2" });
        yield* life.live(said("one", "Violet harbour", { occurrence: "e1" }), expired);
        const before = yield* life.sequence;
        yield* life.live(expired);
        return { held: yield* life.held, columns: yield* life.columns("Violet harbour"), isQuiet: before === (yield* life.sequence), occurrences: yield* life.occurrences };
      }),
    );
    expect(outcome).toEqual({ held: ["one@garden expiring"], columns: [], isQuiet: true, occurrences: ["e1 message removed", "e2 one@garden expiring"] });
  });

  test("a text that goes at the edge of a part goes with its new row, never alone", async () => {
    const outcome = await onStore((starts) =>
      Effect.gen(function* () {
        const seen: Array<unknown> = [];
        let look = Effect.void;
        yield* starts(
          (life) => {
            look = Effect.orDie(Effect.asVoid(Effect.tap(Effect.all([Effect.map(life.held, (held) => held.filter((line) => line.startsWith("secret@"))), life.columns("Violet harbour")]), (found) => Effect.sync(() => seen.push(found)))));
            return Effect.andThen(life.live(said("secret", "Violet harbour")), Effect.andThen(life.live(...many(124), concealed("secret", "expiring"), ...many(75, { from: 500 })), look));
          },
          { betweenParts: Effect.suspend(() => look) },
        );
        return seen;
      }),
    );
    expect(outcome).toEqual([
      [["secret@garden expiring"], []],
      [["secret@garden expiring"], []],
    ]);
  });
});

describe("the message of a write", () => {
  const linked = news({ _tag: "PostLinked", request: "w1", posted: { thread: address("garden"), id: "one", timestamp: now, authorId: "me", contentState: "normal" } });
  const arrived = batch([said("one", "Violet harbour")]);
  interface Kept {
    readonly held: Array<string>;
    readonly found: number;
    readonly told: number;
  }
  const once: Kept = { held: ['one@garden "Violet harbour"'], found: 1, told: 1 };
  const orders: ReadonlyArray<readonly [string, ReadonlyArray<BridgeNews>, Kept]> = [
    ["its link and then the message", [linked, arrived], once],
    ["the message and then its link", [arrived, linked], once],
    ["its link and the message, both twice", [linked, arrived, linked, arrived], once],
    ["the message and its link, both twice", [arrived, linked, arrived, linked], once],
    ["its link alone", [linked, linked], { held: [], found: 0, told: 0 }],
  ];
  for (const [order, events, expected] of orders)
    test(`is kept ${expected.told === 1 ? "once" : "nowhere"} when a bridge reports ${order}`, async () => {
      const outcome = await inOneLife((life) =>
        Effect.gen(function* () {
          yield* life.takes(...events);
          const { rows } = yield* life.mirror.candidates(yield* life.mirror.active, { needle: "Violet", scopes: [garden], after: 0, limit: 10 });
          return { held: yield* life.held, found: rows.length, told: (yield* toldBy(life.read)).length };
        }),
      );
      expect(outcome).toEqual(expected);
    });
});

describe("a refusal", () => {
  const planted = "Violet harbour";
  const logged = <A, E, R>(work: Effect.Effect<A, E, R>) => {
    const lines: Array<string> = [];
    const logger = Logger.make(({ message, cause, logLevel }) => void lines.push(JSON.stringify([logLevel, message, cause])));
    return Effect.map(Effect.provide(work, Logger.layer([logger])), (refusal) => ({ refusal, lines }));
  };

  test("by the store names the class and the SQLite code of the error in the log, and nothing of the message", async () => {
    const outcome = await inOneLife((life) =>
      Effect.gen(function* () {
        yield* life.sql.unsafe(`CREATE TRIGGER planted BEFORE INSERT ON entity BEGIN SELECT RAISE(ABORT, '${planted}'); END`);
        return yield* logged(life.refusal(batch([said("one", planted)])));
      }),
    );
    expect(outcome).toEqual({ refusal: "store", lines: [expect.stringContaining("SqlError, SQLite code 19.")] });
    expect(outcome.lines.join()).not.toMatch(/Violet|harbour|INSERT|garden|"one"/u);
  });

  test("by the store after a defect names its class in the log", async () => {
    const outcome = await inOneLife((life) => logged(life.refusal(batch(many(200)))), { betweenParts: Effect.die(new TypeError(planted)) });
    expect(outcome).toEqual({ refusal: "store", lines: [expect.stringContaining("reported: TypeError.")] });
    expect(outcome.lines.join()).not.toContain("Violet");
  });

  test("of a batch or of a replaced bridge writes no line", async () => {
    const outcome = await inOneLife((life) =>
      Effect.all([logged(life.refusal(batch([said("one", planted)], { checkpoint: step("9", "10") }))), logged(refusalOf(life.intake.takes(batch([said("one", planted)]), () => false)))]),
    );
    expect(outcome).toEqual([
      { refusal: "batch", lines: [] },
      { refusal: "replaced", lines: [] },
    ]);
  });
});
