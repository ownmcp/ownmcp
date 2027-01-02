import { describe, expect, test } from "bun:test";
import type { Change } from "@ownmcp.dev/bridge-sdk/connect";
import type { Message } from "@ownmcp.dev/bridge-sdk/message";
import { mirrorScope } from "@ownmcp.dev/core/mirror-pages";
import { messageScope } from "@ownmcp.dev/mirror/intake";
import { search } from "@ownmcp.dev/mirror/search";
import { Deferred, Effect, Fiber } from "effect";
import { TestClock } from "effect/testing";
import { type CaseAccount, caseNamed } from "../../test/bridge/case-events.ts";
import { account as invented, chat, concealed, created, decodeChange, deleted, edited, emptied, hidden, person, reacted, row, said, text } from "../../test/bridge/changes.ts";
import { batch, confirmedEarly, coverage, current, gap, inOneLife, joined, type Life, millis, news, now, onStore, page, question, refusalOf, step } from "../../test/bridge/intake-desk.ts";
import type { BridgeNews } from "./intake-commit.ts";

const garden = messageScope("garden");

const morning = { since: "09:00", until: "11:00" };

const proven = "garden 09:00-11:00:00.001";

const closes = { betweenParts: Effect.die(new Error("the store closed")) };

const claimed = (life: Life) => Effect.map(life.ranges, (ranges) => ranges.map((range) => range.replace(/^message\{"thread":"(.*)"\}/, "$1")));

const ended = (request: string, range?: Parameters<typeof coverage>[0], more = "unknown") => news({ _tag: "HistoryDone", request, more, ...(range === undefined ? {} : { coverage: coverage(range) }) });

const asksAndAnswers = (life: Life, rows: ReadonlyArray<Message>, range: Parameters<typeof page>[1] = morning, id = "q1", chatId = "garden") => Effect.andThen(life.asks(id, chatId), life.answers(id, page(rows, range), chatId));

const pending = (id: string) => ({ _tag: "Pending", request: question(id).id }) as const;

const pages = (count: number) => Array.from({ length: count }, (_, index) => text(`n${index}`, `Number ${index}`));

const newsOf = async (file: string, id: string, account: CaseAccount = invented) => (await caseNamed(file, id, account)).flatMap((event): ReadonlyArray<BridgeNews> => (event._tag === "Page" || event._tag === "Health" ? [] : [event]));

const searchedIn = (life: Life, query: string, scopes: ReadonlyArray<string>, kinds: ReadonlyArray<string>, options: { readonly rows?: number; readonly cursor?: string } = {}) =>
  search({ query, accounts: [{ account: "a", mirror: life.mirror, scopes, kinds }], interval: { start: millis("09:00"), end: millis("11:00") }, ...options });

describe("the place of a question", () => {
  test("moves with an empty page, and each of two questions has its own", async () => {
    const outcome = await inOneLife((life) =>
      Effect.gen(function* () {
        yield* life.asks("q1");
        yield* life.asks("q2");
        const open = yield* life.questions;
        yield* life.answers("q1", page([], { reached: "early", more: "yes" }));
        yield* life.answers("q2", page([], { reached: "first", more: "no" }));
        return { open, closed: yield* life.questions };
      }),
    );
    expect(outcome).toEqual({ open: ["q1 open - -", "q2 open - -"], closed: ["q1 closed early yes", "q2 closed first no"] });
  });

  test("of a page with 1,200 rows is saved with its last part", async () => {
    const whole = page(pages(1_200), { reached: "early", more: "yes", ...morning });
    const outcome = await onStore((starts) =>
      Effect.gen(function* () {
        const stopped = yield* starts((life) => Effect.andThen(life.asks("q1"), refusalOf(life.answers("q1", whole))), closes);
        const after = yield* starts((life) => Effect.map(Effect.all([life.held, life.questions, life.ranges]), ([held, questions, ranges]) => ({ held: held.length, questions, ranges })));
        const again = yield* starts((life) =>
          Effect.gen(function* () {
            yield* life.asks("q2");
            const shown = yield* life.answers("q2", whole);
            return { shown: shown.length, held: (yield* life.held).length, questions: yield* life.questions, ranges: yield* claimed(life) };
          }),
        );
        return { stopped, after, again };
      }),
    );
    expect(outcome).toEqual({
      stopped: "store",
      after: { held: 125, questions: ["q1 open - -"], ranges: [] },
      again: { shown: 1_200, held: 1_200, questions: ["q1 open - -", "q2 closed early yes"], ranges: [proven] },
    });
  });

  test("stays open after a refusal of the bridge and after its answer is pending", async () => {
    const outcome = await inOneLife((life) =>
      Effect.gen(function* () {
        yield* life.asks("q1");
        yield* life.asks("q2");
        const refused = yield* life.intake.answers(question("q1"), undefined, current);
        const later = yield* life.intake.answers(question("q2"), pending("q2"), current);
        yield* life.takes(batch([said("one", "First")]));
        yield* life.takes(ended("q1", morning), ended("q2", morning));
        return { refused, later, questions: yield* life.questions, ranges: yield* claimed(life) };
      }),
    );
    expect(outcome).toEqual({ refused: undefined, later: pending("q2"), questions: ["q1 closed - unknown", "q2 closed - unknown"], ranges: [proven] });
  });

  test("is not asked for when the question cannot be saved", async () => {
    const refusal = await inOneLife((life) => Effect.andThen(life.asks("q1"), refusalOf(life.asks("q1"))));
    expect(refusal).toBe("store");
  });
});

describe("rows that come later as events", () => {
  const whatsapp = { platform: "whatsapp", id: "account-1" };
  const range = { since: "09:00", until: "11:00" };

  test("are there once and close nothing without the name of a question", async () => {
    const pushed = await newsOf("whatsapp/cases.json", "history-in-pushed-parts", whatsapp);
    const chatId = "12025550102@s.whatsapp.net";
    const messages = pushed.flatMap((event) => (event._tag === "Batch" ? event.changes : [])).flatMap((change) => (change._tag === "MessageCreated" ? [change.message] : []));
    const underOtherNames = (["live", "history"] as const).map((source) => batch(messages.map((message) => created(message, { occurrence: `${source} ${message.id}` })), { source }));
    const named = pushed.map((event): BridgeNews => (event._tag === "Batch" || event._tag === "HistoryDone" ? { ...event, request: question("q1").id } : event));
    const outcome = await inOneLife(
      (life) =>
        Effect.gen(function* () {
          yield* life.asks("q1", chatId);
          yield* life.takes(...pushed);
          const open = yield* life.questions;
          const sequence = yield* life.sequence;
          yield* life.intake.answers(question("q1", chatId), pending("q1"), current);
          yield* life.takes(...named.slice(0, -1), ...pushed, ...underOtherNames);
          const isQuiet = sequence === (yield* life.sequence);
          yield* life.takes(...named.slice(-1));
          return { held: (yield* life.held).map((line) => line.slice(line.indexOf('"'))), open, isQuiet, closed: yield* life.questions, ranges: yield* life.ranges };
        }),
      { account: { ...whatsapp, capabilities: confirmedEarly.capabilities } },
    );
    expect(outcome).toEqual({ held: ['"The first invented message"', '"The second invented message"', '"The third invented message"'], open: ["q1 open - -"], isQuiet: true, closed: ["q1 closed - unknown"], ranges: [] });
  });

  test("are found at once, and the question is closed by its end alone", async () => {
    const events = await newsOf("every-platform.json", "older-messages-as-later-events");
    const request = events.flatMap((event) => (event._tag === "HistoryDone" && event.request !== undefined ? [event.request] : []))[0] ?? "";
    const found = (life: Life) => Effect.map(search({ query: "older invented", accounts: [{ account: "a", mirror: life.mirror, scopes: [messageScope("chat-1")] }] }), ({ hits }) => hits.length);
    const seen = (life: Life) => Effect.all([life.questions, found(life)]);
    const outcome = await onStore((starts) =>
      Effect.gen(function* () {
        const early = yield* starts((life) => Effect.andThen(life.asks(request, "chat-1"), Effect.andThen(life.takes(...events.slice(0, -1)), seen(life))));
        const late = yield* starts((life) => Effect.andThen(life.takes(...events.slice(-1)), seen(life)));
        return [early, late, yield* starts(seen)];
      }),
    );
    expect(outcome).toEqual([
      [[`${request} open - -`], 1],
      [[`${request} closed - yes`], 1],
      [[`${request} closed - yes`], 1],
    ]);
  });
});

describe("the text of a page", () => {
  const start = (life: Life) => life.live(said("one", "First"), reacted("one", "ada", "+"));

  test("replaces the saved one and keeps the reactions, as a page and as later events", async () => {
    const direct = await inOneLife((life) => Effect.andThen(Effect.andThen(start(life), asksAndAnswers(life, [text("one", "Second")])), Effect.all([life.held, claimed(life)])));
    const later = await inOneLife((life) =>
      Effect.gen(function* () {
        yield* start(life);
        yield* life.asks("q1");
        yield* life.intake.answers(question("q1"), pending("q1"), current);
        yield* life.takes(batch([said("one", "Second")], { source: "history", request: "q1" }), ended("q1", morning));
        return [yield* life.held, yield* claimed(life)];
      }),
    );
    const unasked = await inOneLife((life) => Effect.andThen(Effect.andThen(start(life), life.takes(batch([said("one", "Second")], { source: "history" }))), life.held));
    expect({ direct, later, unasked }).toEqual({ direct: [['one@garden "Second" ada+'], [proven]], later: [['one@garden "Second" ada+'], [proven]], unasked: ['one@garden "First" ada+'] });
  });

  for (const [name, chatId, joins, ranges] of [
    ["", "garden", "never", [proven]],
    [" under the other id of the chat", "yard", "behind it", []],
    [" under the known second id of the chat", "yard", "first", [proven, "yard 09:00-11:00:00.001"]],
  ] as const)
    test(`does not replace an edit${name} that came after the question, also when the clock goes back`, async () => {
      const outcome = await inOneLife((life) =>
        Effect.gen(function* () {
          if (joins === "first") yield* life.takes(joined("thread", "garden", "yard"));
          yield* life.live(said("one", "First", { chat: chatId }));
          yield* life.asks("q1");
          yield* TestClock.setTime(millis(now) - 3_600_000);
          yield* life.live(edited("one", "Changed", { chat: chatId }));
          if (joins === "behind it") yield* life.takes(joined("thread", "garden", "yard"));
          const shown = yield* life.answers("q1", page([text("one", "First")], morning));
          return { held: yield* life.held, ranges: yield* claimed(life), shown };
        }),
      );
      expect(outcome).toEqual({ held: [`one@${chatId} "Changed"`], ranges: [...ranges], shown: ['one "First"'] });
    });

  test("replaces none of 700 edits that came after the question", async () => {
    const outcome = await inOneLife((life) =>
      Effect.gen(function* () {
        yield* life.live(...Array.from({ length: 700 }, (_, index) => said(`n${index}`, "First")));
        yield* life.asks("q1");
        yield* life.takes(batch(Array.from({ length: 700 }, (_, index) => edited(`n${index}`, "Changed"))));
        yield* life.answers("q1", page(Array.from({ length: 700 }, (_, index) => text(`n${index}`, "First")), morning));
        return new Set((yield* life.held).map((line) => line.slice(line.indexOf('"'))));
      }),
    );
    expect(outcome).toEqual(new Set(['"Changed"']));
  });

  test("is there before an event that comes behind it, also between its parts", async () => {
    const outcome = await inOneLife(
      (life) =>
        Effect.gen(function* () {
          yield* life.asks("q1");
          const answering = yield* Effect.forkChild(life.answers("q1", page(pages(1_200), morning)));
          yield* Effect.yieldNow;
          yield* life.live(edited("n1199", "Changed"));
          yield* Fiber.join(answering);
          return { last: (yield* life.held).filter((line) => line.startsWith("n1199@")), lost: yield* life.lost };
        }),
    );
    expect(outcome).toEqual({ last: ['n1199@garden "Changed"'], lost: [] });
  });

  test("without a row that the bridge could not read claims nothing, each time that it is read", async () => {
    const outcome = await inOneLife((life) =>
      Effect.gen(function* () {
        const shown: Array<ReadonlyArray<string>> = [];
        for (const id of ["q1", "q2"]) {
          yield* life.asks(id);
          yield* TestClock.adjust(1_000);
          yield* life.takes(gap({ chat: "garden", source: "history" }));
          shown.push(yield* life.answers(id, page([text("one", "First"), text("two", "Second")], morning)));
        }
        return { shown, held: yield* life.held, lost: yield* life.lost, ranges: yield* claimed(life), questions: yield* life.questions };
      }),
    );
    expect(outcome).toEqual({
      shown: [
        ['one "First"', 'two "Second"'],
        ['one "First"', 'two "Second"'],
      ],
      held: ['one@garden "First"', 'two@garden "Second"'],
      lost: [`${garden} message`, `${garden} message`],
      ranges: [],
      questions: ["q1 closed - unknown", "q2 closed - unknown"],
    });
  });

  test("of an older question replaces nothing once changes are missing", async () => {
    const outcome = await inOneLife((life) =>
      Effect.gen(function* () {
        yield* life.live(said("one", "First"));
        yield* life.asks("q1");
        yield* life.takes(gap({ chat: "garden" }));
        yield* life.asks("q2");
        yield* life.answers("q2", page([text("one", "Second")], morning));
        yield* life.answers("q1", page([text("one", "First")], morning));
        return [yield* life.held, yield* claimed(life)];
      }),
    );
    expect(outcome).toEqual([['one@garden "Second"'], [proven]]);
  });

  for (const isWithheld of [true, false])
    test(`fills a message that ${isWithheld ? "had no text" : "was unknown"} when its edit came after the question, and says that the edit is missing`, async () => {
      const outcome = await inOneLife((life) =>
        Effect.gen(function* () {
          if (isWithheld) yield* life.live(concealed("one", "withheld", { by: "ada" }));
          yield* life.asks("q1");
          yield* life.live(edited("one", "Changed"));
          yield* life.answers("q1", page([text("one", "First")], morning));
          return [yield* life.held, yield* life.lost, yield* claimed(life)];
        }),
      );
      expect(outcome).toEqual([['one@garden "First"'], [`${garden} message`], []]);
    });

  test("goes to the chat that each row names, and a row of another chat claims nothing", async () => {
    const outcome = await inOneLife((life) => Effect.andThen(asksAndAnswers(life, [text("one", "First"), text("two", "Second", { chat: "yard" })]), Effect.all([life.held, life.ranges])));
    expect(outcome).toEqual([['one@garden "First"', 'two@yard "Second"'], []]);
  });
});

describe("a proven range", () => {
  test("comes from the finished history of a chat alone", async () => {
    const outcome = await inOneLife((life) =>
      Effect.gen(function* () {
        for (let at = 0; at < 100; at += 1) yield* life.takes(batch([said(`n${at}`, `Number ${at}`, { chat: at % 2 === 0 ? "garden" : "yard" })], { checkpoint: step(at === 0 ? null : `${at}`, `${at + 1}`) }));
        const before = yield* life.ranges;
        yield* life.takes(news({ _tag: "PostLinked", request: "w1", posted: { thread: { platform: invented.platform, account: invented.id, id: "garden" }, id: "n0", timestamp: now } }));
        yield* asksAndAnswers(life, []);
        return { before, garden: yield* life.covers("garden", "09:00", "11:00"), yard: yield* life.covers("yard", "09:00", "11:00"), ranges: yield* claimed(life), members: yield* life.sql`SELECT kind FROM coverage WHERE kind <> 'searchable'` };
      }),
    );
    expect(outcome).toEqual({ before: [], garden: true, yard: false, ranges: [proven], members: [] });
  });

  const conditions: ReadonlyArray<readonly [string, (life: Life) => Effect.Effect<unknown, unknown>, ReadonlyArray<string>]> = [
    ["everything is known", (life) => asksAndAnswers(life, [text("one", "First")]), [proven]],
    ["it names no times", (life) => asksAndAnswers(life, [text("one", "First")], { covered: ["text"] }), []],
    ["its texts are not covered", (life) => asksAndAnswers(life, [text("one", "First")], { ...morning, covered: ["files"] }), []],
    ["it starts at the question", (life) => asksAndAnswers(life, [text("one", "First")], { since: "12:00", until: "13:00" }), []],
    ["it goes on after the question", (life) => asksAndAnswers(life, [text("one", "First")], { since: "09:00", until: "13:00" }), ["garden 09:00-12:00"]],
    ["it is one moment", (life) => asksAndAnswers(life, [text("one", "First")], { since: "10:00", until: "10:00" }), ["garden 10:00-10:00:00.001"]],
    ["one of its rows has no text", (life) => asksAndAnswers(life, [text("one", "First"), hidden("two", "withheld")]), []],
    ["a saved message in it has no text", (life) => Effect.andThen(life.live(concealed("two", "withheld")), asksAndAnswers(life, [text("one", "First")])), []],
    ["a message without a text is outside of it", (life) => Effect.andThen(life.live(concealed("two", "withheld", { sent: "08:00" })), asksAndAnswers(life, [text("one", "First")])), [proven]],
    ["a message without a text is under the other id of the chat", (life) => Effect.andThen(life.takes(joined("thread", "garden", "yard"), batch([concealed("two", "withheld", { chat: "yard" })])), asksAndAnswers(life, [text("one", "First")])), []],
    ["the chat has two ids", (life) => Effect.andThen(life.takes(joined("thread", "garden", "yard")), asksAndAnswers(life, [text("one", "First")])), [proven, "yard 09:00-11:00:00.001"]],
    [
      "the second id of the chat became known after the question",
      (life) => Effect.andThen(life.asks("q1"), Effect.andThen(life.takes(joined("thread", "garden", "yard")), life.answers("q1", page([text("one", "First")], morning)))),
      [],
    ],
    ["changes of the whole account are missing since the question", (life) => Effect.andThen(life.asks("q1"), Effect.andThen(life.takes(gap()), life.answers("q1", page([text("one", "First")], morning)))), []],
    ["changes of another chat are missing", (life) => Effect.andThen(life.asks("q1"), Effect.andThen(life.takes(gap({ chat: "yard" })), life.answers("q1", page([text("one", "First")], morning)))), [proven]],
  ];
  for (const [name, plays, ranges] of conditions)
    test(`${ranges.length === 0 ? "is not claimed" : "is claimed"} when ${name}`, async () => {
      const outcome = await inOneLife((life) => Effect.andThen(plays(life), Effect.all([claimed(life), life.held])));
      expect({ ranges: outcome[0], isSaved: outcome[1].includes('one@garden "First"') }).toEqual({ ranges: [...ranges], isSaved: true });
    });

  test("is not claimed for a question of an earlier start", async () => {
    const outcome = await onStore((starts) =>
      Effect.andThen(
        starts((life) => life.asks("q1")),
        starts((life) => Effect.andThen(life.takes(batch([said("one", "First")], { source: "history", request: "q1" }), ended("q1", morning)), Effect.all([life.held, life.questions, life.ranges]))),
      ),
    );
    expect(outcome).toEqual([['one@garden "First"'], ["q1 closed - unknown"], []]);
  });

  test("has the fence of the time before its question", async () => {
    let epoch = 3;
    const outcome = await inOneLife(
      (life) =>
        Effect.gen(function* () {
          yield* life.asks("q1");
          epoch = 4;
          yield* life.answers("q1", page([text("one", "First")], morning));
          return yield* life.sql`SELECT fence_epoch AS epoch FROM coverage`;
        }),
      { journal: { fenceOf: (account, entity) => Effect.succeed(account === invented.id && entity.length > 0 ? epoch : 0) } },
    );
    expect(outcome).toEqual([{ epoch: 3 }]);
  });

  const start = (life: Life) => Effect.andThen(asksAndAnswers(life, [text("one", "First")]), asksAndAnswers(life, [text("two", "Second", { chat: "yard" })], morning, "q2", "yard"));

  test("ends with a gap for messages of its chat or of the account", async () => {
    const outcome = await inOneLife((life) =>
      Effect.gen(function* () {
        yield* start(life);
        const after = (event: BridgeNews) => Effect.andThen(life.takes(event), claimed(life));
        return [yield* after(gap({ kinds: ["PersonUpdated"] })), yield* after(gap({ chat: "garden" })), yield* after(gap())];
      }),
    );
    expect(outcome).toEqual([[proven, "yard 09:00-11:00:00.001"], ["yard 09:00-11:00:00.001"], []]);
  });

  const ends: ReadonlyArray<readonly [string, Change, boolean]> = [
    ["ends with a message without a text inside of it", concealed("three", "withheld"), false],
    ["stays with a message without a text outside of it", concealed("three", "withheld", { sent: "11:30" }), true],
    ["ends when a message inside of it can be seen once", concealed("one", "view_once"), false],
  ];
  for (const [name, change, isLeft] of ends)
    test(name, async () => {
      const ranges = await inOneLife((life) => Effect.andThen(Effect.andThen(start(life), life.live(change)), claimed(life)));
      expect(ranges).toEqual([...(isLeft ? [proven] : []), "yard 09:00-11:00:00.001"]);
    });
});

describe("a search", () => {
  test("finds no name of a person who never wrote, also after a rebuild", async () => {
    const hits = await inOneLife((life) =>
      Effect.gen(function* () {
        const found = Effect.map(
          Effect.forEach(["Vi", "Viole"], (query) => search({ query, accounts: [{ account: "a", mirror: life.mirror, scopes: [mirrorScope("person"), garden, mirrorScope("thread")] }] })),
          (results) => results.map((result) => result.hits.length),
        );
        yield* life.live(person("vera", "Violet"), said("one", "First"));
        const before = yield* found;
        const { slot } = yield* life.mirror.active;
        const isRebuilt = yield* life.mirror.reindexed(slot);
        return { before, after: yield* found, isRebuilt };
      }),
    );
    expect(hits).toEqual({ before: [0, 0], after: [0, 0], isRebuilt: true });
  });

  test("of a proven chat proves that a text is absent, also when a person arrives between its pages", async () => {
    const outcome = await inOneLife((life) =>
      Effect.gen(function* () {
        yield* asksAndAnswers(life, [text("one", "First"), text("two", "Second")]);
        const first = yield* searchedIn(life, "zz", [garden], ["message", "person"], { rows: 1 });
        yield* life.live(person("vera", "Vera"));
        const last = yield* searchedIn(life, "zz", [garden], ["message", "person"], first.cursor === null ? {} : { cursor: first.cursor });
        return { hasMore: first.cursor !== null, isLast: last.exhausted, isAbsent: last.negative };
      }),
    );
    expect(outcome).toEqual({ hasMore: true, isLast: true, isAbsent: true });
  });

  test("of the messages of a proven chat and the list of chats proves nothing", async () => {
    const absent = await inOneLife((life) =>
      Effect.gen(function* () {
        yield* life.live(chat("garden", "Garden"));
        yield* asksAndAnswers(life, [text("one", "First")]);
        return [(yield* searchedIn(life, "zzz", [garden], ["message"])).negative, (yield* searchedIn(life, "zzz", [garden, mirrorScope("thread")], ["message", "thread"])).negative];
      }),
    );
    expect(absent).toEqual([true, false]);
  });
});

describe("a second id", () => {
  test("of a message leads its edit and its deletion to the saved row", async () => {
    const outcome = await inOneLife((life) =>
      Effect.gen(function* () {
        yield* life.takes(batch([said("old", "First")]), joined("message", "old", "new"), batch([edited("new", "Changed")]));
        const changed = yield* life.held;
        yield* life.live(deleted("new"));
        return [changed, yield* life.held];
      }),
    );
    expect(outcome).toEqual([['old@garden "Changed"'], []]);
  });

  test("of a message that stands in two chats deletes neither, and says so for the chat of the deletion", async () => {
    const outcome = await inOneLife((life) =>
      Effect.andThen(life.takes(batch([said("old", "First"), said("old", "Second", { chat: "yard" })]), joined("message", "old", "new"), batch([deleted("new")])), Effect.all([life.held, life.lost])),
    );
    expect(outcome).toEqual([['old@garden "First"', 'old@yard "Second"'], [`${garden} message`]]);
  });

  for (const [id, chats] of [
    ["phone-id-and-hidden-id", { "120363000000000001@g.us": "120363000000000001@g.us" }],
    ["own-chat-under-both-ids", { "12025550101@s.whatsapp.net": "100000000000001@lid" }],
  ] as const)
    test(`keeps one row when the first message comes again (${id})`, async () => {
      const whatsapp = { platform: "whatsapp", id: "account-1" };
      const events = await newsOf("whatsapp/cases.json", id, whatsapp);
      const other = Object.values(chats)[0] ?? "";
      const [first] = events;
      if (first?._tag !== "Batch") throw new Error("the case starts with a message");
      const again: BridgeNews = { ...first, changes: first.changes.map((change) => (change._tag === "MessageCreated" ? decodeChange(renamed(change, whatsapp, other)) : change)) };
      const outcome = await inOneLife(
        (life) =>
          Effect.gen(function* () {
            yield* life.takes(...events);
            const held = yield* life.held;
            yield* life.takes(again);
            return { isSame: Bun.deepEquals(held, yield* life.held), lost: yield* life.lost, groups: yield* life.sql<{ readonly held: number }>`SELECT count(*) AS held FROM intake_alias GROUP BY kind, saved` };
          }),
        { account: { ...whatsapp, capabilities: confirmedEarly.capabilities } },
      );
      expect(outcome).toEqual({ isSame: true, lost: [], groups: [{ held: 2 }] });
    });
});

const renamed = (change: Extract<Change, { readonly _tag: "MessageCreated" }>, { platform, id: account }: { readonly platform: string; readonly id: string }, id: string) => {
  const { message } = change;
  if (message.contentState !== "normal") throw new Error("the first message has a text");
  return { _tag: "MessageCreated", message: { id: message.id, thread: { platform, account, id }, timestamp: "2026-12-01T10:00:00.000Z", contentState: "normal", author: { id: message.author.id, isSelf: message.author.isSelf }, text: message.text, mentions: [], attachments: [] } };
};

describe("a bridge that confirms before a change is saved", () => {
  const starts = (count: number, ends: (life: Life, start: number) => Effect.Effect<unknown, unknown> = () => Effect.void, account = confirmedEarly) =>
    onStore((lives) =>
      Effect.gen(function* () {
        for (let start = 0; start < count; start += 1) yield* lives((life) => Effect.andThen(TestClock.adjust(1_000), ends(life, start)), { account });
        return yield* lives((life) => life.lost, { account });
      }),
    );
  const missing = "everywhere message+thread";

  test("has one gap for each start after a run that connected", async () => {
    expect(await starts(3, (life) => life.live(said("one", "First")))).toEqual([missing, missing, missing]);
  });

  test("has no gap for a start that never connected, and one for the run before it", async () => {
    expect([await starts(3, (life) => life.intake.neverConnected), await starts(2, (life, start) => (start === 0 ? Effect.void : life.intake.neverConnected))]).toEqual([[], [missing]]);
  });

  test("has no gap when each change comes behind a checkpoint", async () => {
    expect(await starts(2, () => Effect.void, { ...confirmedEarly, capabilities: { ...confirmedEarly.capabilities, deliveries: [{ scope: "account", changeKinds: ["MessageCreated"], delivery: "checkpointed" }] } })).toEqual([]);
  });

  test("ends the proven ranges with that gap", async () => {
    const outcome = await onStore((lives) =>
      Effect.gen(function* () {
        const before = yield* lives((life) => Effect.andThen(asksAndAnswers(life, [text("one", "First")]), claimed(life)), { account: confirmedEarly });
        return [before, yield* lives(claimed, { account: confirmedEarly })];
      }),
    );
    expect(outcome).toEqual([[proven], []]);
  });
});

test("a chat that is emptied after the question brings nothing back with its page, and its range is claimed", async () => {
  const outcome = await inOneLife((life) =>
    Effect.gen(function* () {
      yield* life.live(row("r1", "Room"), said("one", "First"));
      yield* life.asks("q1");
      yield* life.live(emptied("ThreadCleared", "garden", { last: "10:00" }));
      const shown = yield* life.answers("q1", page([text("one", "First"), text("two", "Second", { sent: "10:30" })], morning));
      return { shown, held: yield* life.held, ranges: yield* claimed(life) };
    }),
  );
  expect(outcome).toEqual({ shown: ['two "Second"'], held: ["room r1: Room", 'two@garden "Second"'], ranges: [proven] });
});

test("a page that waits for a held store is saved before the caller gets it", async () => {
  const outcome = await inOneLife((life) =>
    Effect.gen(function* () {
      yield* life.asks("q1");
      const [held, free] = [yield* Deferred.make<void>(), yield* Deferred.make<void>()];
      const holder = yield* Effect.forkChild(life.mirror.atomically(Effect.andThen(Deferred.succeed(held, undefined), Deferred.await(free))));
      yield* Deferred.await(held);
      let isGiven = false;
      const answering = yield* Effect.forkChild(Effect.tap(life.answers("q1", page([text("one", "First")], morning)), () => Effect.sync(() => (isGiven = true))));
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;
      const early = isGiven;
      yield* Deferred.succeed(free, undefined);
      yield* Fiber.join(holder);
      return { early, shown: yield* Fiber.join(answering), held: yield* life.held };
    }),
  );
  expect(outcome).toEqual({ early: false, shown: ['one "First"'], held: ['one@garden "First"'] });
});
