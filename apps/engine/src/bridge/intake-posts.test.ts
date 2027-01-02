import { describe, expect, test } from "bun:test";
import type { Change } from "@ownmcp.dev/bridge-sdk/connect";
import { type PostRequest, WriteOutcome, WriteRequestId } from "@ownmcp.dev/bridge-sdk/post";
import { messageScope } from "@ownmcp.dev/mirror/intake";
import { Effect, Schema, Stream } from "effect";
import { TestClock } from "effect/testing";
import { address, at, concealed, created, decodeEvent, decodeMessage, deleted, edited, emptied, reacted, text } from "../../test/bridge/changes.ts";
import { batch, current, gap, inOneLife, joined, type Life, millis, now, onStore, page, refusalOf } from "../../test/bridge/intake-desk.ts";
import type { BridgeNews } from "./intake-commit.ts";
import { postContentOf } from "./intake-rows.ts";

const garden = messageScope("garden");

const request = WriteRequestId.make("w1");

const own = "Violet harbour";

const platforms = "Amber harbour";

const changed = "Copper harbour";

const day = 86_400_000;

const decodeOutcome = Schema.decodeUnknownSync(WriteOutcome);

const linked = (posted: Readonly<Record<string, unknown>> = {}) => {
  const event = decodeEvent({ _tag: "PostLinked", request, posted: { id: "one", thread: address("garden"), timestamp: at("10:00"), authorId: "me", contentState: "normal", ...posted } });
  if (event._tag !== "PostLinked") throw new Error("this event links no post");
  return event;
};

const post = (words = own, { id = request, chat = "garden", ...content }: Partial<PostRequest["content"]> & { readonly id?: WriteRequestId; readonly chat?: string } = {}): PostRequest => ({
  id,
  thread: linked({ thread: address(chat) }).posted.thread,
  content: { text: words, ...content },
});

const version = (words: string, { id = "one", by = "me", isSelf = true, chat = "garden", sent = "10:01", files = [] }: { readonly id?: string; readonly by?: string | null; readonly isSelf?: boolean | null; readonly chat?: string; readonly sent?: string; readonly files?: ReadonlyArray<string> } = {}) =>
  decodeMessage({ id, thread: address(chat), timestamp: at(sent), contentState: "normal", author: { id: by, isSelf }, text: words, mentions: [], attachments: files.map((file) => ({ id: file })) });

const arrives = (...given: Parameters<typeof version>) => batch([created(version(...given))]);

const platform = arrives(platforms);

const Body = Schema.fromJsonString(
  Schema.Struct({
    timestamp: Schema.String,
    contentState: Schema.String,
    text: Schema.optionalKey(Schema.String),
    author: Schema.optionalKey(Schema.Struct({ id: Schema.NullOr(Schema.String) })),
    authorId: Schema.optionalKey(Schema.String),
    attachments: Schema.optionalKey(Schema.Array(Schema.Struct({ id: Schema.String }))),
    reactions: Schema.Array(Schema.Struct({ emoji: Schema.String })),
  }),
);

const decodeBody = Schema.decodeUnknownSync(Body);

const messages = ({ sql }: Pick<Life, "sql">) =>
  Effect.map(sql<{ readonly source: string; readonly body: string }>`SELECT source, body FROM entity WHERE kind = 'message' AND removed_at IS NULL ORDER BY id`, (rows) =>
    rows.map(({ source, body }) => {
      const { timestamp, contentState, text: words, author, authorId, attachments = [], reactions } = decodeBody(body);
      return [source, words === undefined ? contentState : `"${words}"`, timestamp.slice(11, 16), author?.id ?? authorId ?? "nobody", ...attachments.map(({ id }) => id), ...reactions.map(({ emoji }) => emoji)].join(" ");
    }),
  );

const open = ({ sql }: Pick<Life, "sql">) => Effect.map(sql<{ readonly request: string; readonly sent: number }>`SELECT request, sent FROM intake_post ORDER BY request`, (rows) => rows.map((row) => `${row.request} ${row.sent}`));

const stateOf = (life: Life) => Effect.all({ messages: messages(life), open: open(life), lost: life.lost });

const wordsIn = (life: Life, ...all: ReadonlyArray<string>) => Effect.map(Effect.all(all.map((words) => life.columns(words))), (found) => found.flat());

type Event = BridgeNews | "clock back" | "start";

const plays = (events: ReadonlyArray<Event>, { first = post(), before = [] }: { readonly first?: PostRequest; readonly before?: ReadonlyArray<BridgeNews> } = {}) =>
  onStore((starts) =>
    Effect.gen(function* () {
      const parts: Array<Array<Exclude<Event, "start">>> = [[]];
      for (const event of events) {
        if (event === "start") parts.push([]);
        else parts.at(-1)?.push(event);
      }
      let time = millis(now);
      const waits = (millis: number) => TestClock.setTime((time += millis));
      const takes = (life: Life, part: ReadonlyArray<Exclude<Event, "start">>) => Effect.forEach(part, (event) => Effect.andThen(waits(event === "clock back" ? -3_600_000 : 1_000), event === "clock back" ? Effect.void : life.takes(event)), { discard: true });
      yield* starts((life) => Effect.andThen(Effect.andThen(takes(life, before), life.intake.posts(first, current)), takes(life, parts[0] ?? [])));
      for (const part of parts.slice(1)) yield* starts((life) => takes(life, part));
      return yield* starts((life) => Effect.all({ state: stateOf(life), words: wordsIn(life, own, platforms, changed) }));
    }),
  ).then(({ state, words }) => ({ ...state, words }));

type Played = Awaited<ReturnType<typeof plays>>;

const ordersOf = <T>(all: ReadonlyArray<T>): ReadonlyArray<ReadonlyArray<T>> => (all.length < 2 ? [all] : all.flatMap((one, index) => ordersOf(all.toSpliced(index, 1)).map((rest) => [one, ...rest])));

const atOnce = 8;

const inEveryOrder = async (events: Readonly<Record<string, Event>>, options: Parameters<typeof plays>[1] = {}) => {
  const orders = ordersOf(Object.keys(events));
  const played: Array<{ readonly order: string; readonly names: ReadonlyArray<string> } & Played> = [];
  for (let from = 0; from < orders.length; from += atOnce)
    played.push(
      ...(await Promise.all(
        orders.slice(from, from + atOnce).map(async (names, index) => {
          const between = (from + index) % 2 === 0;
          const order = names.flatMap((name): ReadonlyArray<Event> => [...(between ? (["start"] as const) : []), events[name] ?? "start"]);
          return { order: `${names.join(", ")}${between ? " with new starts" : ""}`, names, ...(await plays(order, options)) };
        }),
      )),
    );
  return played;
};

const different = (played: ReadonlyArray<{ readonly order: string } & Played>, { messages: wanted }: { readonly messages: ReadonlyArray<string> }, isRight: (one: Played) => boolean = () => true) =>
  played.filter((one) => !Bun.deepEquals(one.messages, wanted) || one.open.length > 0 || !isRight(one));

describe("a post whose message the bridge names", () => {
  test("is in the mirror with its content, its author and the time of the provider, and its waiting text is gone", async () => {
    const mention = { kind: "user", id: "bo", start: 0, end: 6, isSelf: false } as const;
    const outcome = await inOneLife((life) =>
      Effect.gen(function* () {
        yield* life.intake.posts(post(own, { mentions: [mention], replyTo: { messageId: "zero" } }), current);
        yield* life.takes(linked());
        const { rows } = yield* life.mirror.candidates(yield* life.mirror.active, { needle: "Violet", scopes: [garden], after: 0, limit: 10 });
        const saved = yield* life.sql<{ readonly source: string; readonly scope: string; readonly attribution: string; readonly body: string }>`SELECT source, scope, attribution, body FROM entity`;
        return { found: rows.length, open: yield* open(life), saved: saved.map((row) => ({ ...row, attribution: JSON.parse(row.attribution), body: JSON.parse(row.body) })) };
      }),
    );
    expect(outcome).toEqual({
      found: 1,
      open: [],
      saved: [
        {
          source: "post",
          scope: garden,
          attribution: { author: { id: "me", name: null } },
          body: { id: "one", thread: address("garden"), timestamp: at("10:00"), contentState: "normal", author: { id: "me", isSelf: true }, text: own, mentions: [mention], replyTo: { messageId: "zero" }, attachments: [], reactions: [], editedAt: null, filesAt: null },
        },
      ],
    });
  });

  test("is in the mirror after a lookup found it", async () => {
    const outcome = await inOneLife((life) => Effect.gen(function* () {
      yield* life.intake.posts(post(), current);
      yield* life.intake.found(request, linked().posted, current);
      return yield* stateOf(life);
    }));
    expect(outcome).toEqual({ messages: [`post "${own}" 10:00 me`], open: [], lost: [] });
  });

  test("stands nowhere but in its waiting text before, and nowhere at all after a refusal", async () => {
    const outcome = await inOneLife((life) =>
      Effect.gen(function* () {
        yield* life.intake.posts(post(), current);
        const waiting = { ...(yield* stateOf(life)), words: yield* life.columns(own), sequence: yield* life.sequence };
        yield* life.intake.settles({ _tag: "Unknown", request });
        const unclear = yield* open(life);
        yield* life.intake.settles(decodeOutcome({ _tag: "Rejected", request, reason: { _tag: "Forbidden" } }));
        return { waiting, unclear, refused: yield* stateOf(life), words: yield* life.columns(own) };
      }),
    );
    expect(outcome).toEqual({ waiting: { messages: [], open: ["w1 0"], lost: [], words: ["intake_post.content"], sequence: 0 }, unclear: ["w1 0"], refused: { messages: [], open: [], lost: [] }, words: [] });
  });

  test("keeps what a message may hold: two files without a place, whole characters, and mentions inside the text", async () => {
    const file = (name: string) => ({ name, contentType: "image/png", size: 3, sha256: "0", content: Stream.empty });
    const bodyOf = (given: PostRequest) =>
      inOneLife((life) =>
        Effect.gen(function* () {
          yield* life.intake.posts(given, current);
          yield* life.takes(linked());
          const [row] = yield* life.sql<{ readonly body: string }>`SELECT body FROM entity`;
          const { text: words, mentions, attachments } = JSON.parse(row?.body ?? "{}");
          return { words, mentions, attachments };
        }),
      );
    expect(await bodyOf(post("", { files: [file("a.png"), file("b.png")] }))).toEqual({
      words: "",
      mentions: [],
      attachments: [
        { id: "own-1", name: "a.png", contentType: "image/png", size: 3 },
        { id: "own-2", name: "b.png", contentType: "image/png", size: 3 },
      ],
    });
    expect(await bodyOf(post("Half \ud83d"))).toEqual({ words: "Half \ufffd", mentions: [], attachments: [] });
    expect(await bodyOf(post("Hi", { mentions: [{ kind: "user", id: "bo", start: 0, end: 9, isSelf: false }] }))).toEqual({ words: "Hi", mentions: [], attachments: [] });
  });

  test("of another account writes no message and says that changes are missing, and the right name still saves it", async () => {
    const outcome = await inOneLife((life) =>
      Effect.gen(function* () {
        yield* life.intake.posts(post(), current);
        yield* life.takes(linked({ thread: { ...address("garden"), account: "account-2" } }));
        const wrong = yield* stateOf(life);
        yield* life.takes(linked());
        return { wrong, right: yield* stateOf(life) };
      }),
    );
    expect(outcome).toEqual({ wrong: { messages: [], open: ["w1 0"], lost: ["everywhere message"] }, right: { messages: [`post "${own}" 10:00 me`], open: [], lost: ["everywhere message"] } });
  });

  test("is neither held nor saved for a worker that was replaced", async () => {
    const outcome = await inOneLife((life) =>
      Effect.gen(function* () {
        const replaced = () => false;
        const posts = yield* refusalOf(life.intake.posts(post(), replaced));
        const held = yield* open(life);
        yield* life.intake.posts(post(), current);
        const found = yield* refusalOf(life.intake.found(request, linked().posted, replaced));
        const takes = yield* refusalOf(life.intake.takes(linked(), replaced));
        return { posts, held, found, takes, state: yield* stateOf(life) };
      }),
    );
    expect(outcome).toEqual({ posts: "replaced", held: [], found: "replaced", takes: "replaced", state: { messages: [], open: ["w1 0"], lost: [] } });
  });
});

describe("a post and the platform's own version", () => {
  const final = [`bridge "${platforms}" 10:01 me`];

  test("end as the platform's version in every order, also if the clock goes back", async () => {
    const played = await inEveryOrder({ link: linked(), "link again": linked(), platform, "clock back": "clock back" });
    expect(played).toHaveLength(24);
    expect(different(played, { messages: final }, ({ lost }) => lost.length === 0)).toEqual([]);
  });

  for (const [what, options] of [
    ["the text with a time", { at: "10:05" }],
    ["the text without a time", { occurrence: "e1" }],
    ["the text and the files with a time", { at: "10:05", files: ["new"] }],
    ["the text and the files without a time", { occurrence: "e1", files: ["new"] }],
  ] as const)
    test(`keep an edit of ${what} that came behind either of them`, async () => {
      const played = await inEveryOrder({ link: linked(), platform: arrives(platforms, { files: ["given"] }), edit: batch([edited("one", changed, { by: "me", ...options })]) });
      const files = "files" in options ? "new" : "given";
      expect(played.map(({ names, messages: held, lost }) => ({ isFirst: names[0] === "edit", held, lost })).filter(({ isFirst, held, lost }) => !Bun.deepEquals({ held, lost }, isFirst ? { held: [`bridge "${platforms}" 10:01 me given`], lost: [`${garden} message`] } : { held: [`bridge "${changed}" 10:01 me ${files}`], lost: [] }))).toEqual([]);
    });

  test("keep a reaction, and the same reaction again changes nothing", async () => {
    const heart = batch([reacted("one", "bo", "+", { occurrence: "r1" })]);
    const outcome = await inOneLife((life) =>
      Effect.gen(function* () {
        yield* life.intake.posts(post(), current);
        yield* life.takes(linked(), heart);
        const marked = yield* messages(life);
        yield* life.takes(platform);
        const sequence = yield* life.sequence;
        yield* life.takes(heart);
        return { marked, held: yield* messages(life), isQuiet: sequence === (yield* life.sequence) };
      }),
    );
    expect(outcome).toEqual({ marked: [`post "${own}" 10:00 me +`], held: [`bridge "${platforms}" 10:01 me +`], isQuiet: true });
  });

  test("are gone in every order with a deletion of the message, and no column holds their words", async () => {
    const played = await inEveryOrder({ link: linked(), "link again": linked(), platform, deletion: batch([deleted("one", { by: "me" })]) });
    expect(different(played, { messages: [] }, ({ words }) => words.length === 0)).toEqual([]);
  });

  for (const tag of ["ThreadCleared", "ThreadDeleted"] as const)
    test(`are gone in every order with ${tag === "ThreadCleared" ? "an emptied" : "a deleted"} chat, and no column holds their words`, async () => {
      const played = await inEveryOrder({ link: linked(), "link again": linked(), platform, deletion: batch([emptied(tag, "garden", { last: "10:30", occurrence: "d1" })]) });
      expect(different(played, { messages: [] }, ({ words }) => words.length === 0)).toEqual([]);
    });

  test("are gone in every order with a chat that was emptied up to a time between the two", async () => {
    const played = await inEveryOrder({ link: linked({ timestamp: at("10:30") }), platform, deletion: batch([emptied("ThreadCleared", "garden", { last: "10:10" })]) });
    expect(different(played, { messages: [] }, ({ words }) => words.length === 0)).toEqual([]);
  });

  test("from a provider without authors: the own version takes the place of the post, and a stranger's does not", async () => {
    const link = linked({ authorId: null });
    const stranger = arrives("Somebody else", { by: "eve", isSelf: false });
    expect(await plays([link, platform])).toMatchObject({ messages: final, lost: [] });
    expect(await plays([link, stranger])).toMatchObject({ messages: [`post "${own}" 10:00 nobody`], lost: [`${garden} message`] });
    expect(await plays([linked({ authorId: null, timestamp: at("10:30") }), batch([emptied("ThreadCleared", "garden", { last: "10:10", occurrence: "d1" })]), stranger])).toMatchObject({ messages: [`post "${own}" 10:30 nobody`] });
  });

  test("under the id of a stranger's message leave each other alone, and a gap says so", async () => {
    const stranger = arrives("Somebody else", { by: "eve", isSelf: false });
    const lost = [`${garden} message`];
    const held = [`post "${own}" 10:00 me`];
    expect(await plays([stranger, linked()])).toMatchObject({ messages: ['bridge "Somebody else" 10:01 eve'], open: [], lost });
    expect(await plays([linked(), stranger])).toMatchObject({ messages: held, lost });
    expect(await plays([linked(), batch([edited("one", changed, { by: "eve", at: "10:05" })])])).toMatchObject({ messages: held, lost });
    expect(await plays([linked(), batch([deleted("one", { by: "eve" })])])).toMatchObject({ messages: held, lost });
  });

  test("that the platform removed under the other id of the person stay away", async () => {
    expect(await plays([arrives(platforms, { by: "lid" }), batch([deleted("one", { by: "lid" })]), linked()])).toEqual({ messages: [], open: [], lost: [], words: [] });
  });

  test("of a message that goes away by itself keep no words, in both orders and if only one of them says it", async () => {
    const link = linked({ contentState: "expiring", expiresAt: at("11:00") });
    const vanishing = batch([concealed("one", "expiring", { by: "me", sent: "10:01" })]);
    expect(await plays([link])).toEqual({ messages: ["post expiring 10:00 me"], open: [], lost: [], words: [] });
    for (const events of [[link, vanishing], [vanishing, link], [linked(), vanishing], [link, platform], [platform, link]])
      expect(await plays(events)).toMatchObject({ messages: ["bridge expiring 10:01 me"], open: [], words: [] });
  });

  test("with a version that the bridge could not read keep the text of the post until a readable one comes", async () => {
    const unread = batch([concealed("one", "withheld", { by: "me", sent: "10:01" })]);
    expect(await plays([unread, linked()])).toMatchObject({ messages: [`post "${own}" 10:01 me`], lost: [] });
    expect(await plays([linked(), unread])).toMatchObject({ messages: [`post "${own}" 10:00 me`], lost: [] });
    expect(await plays([linked(), unread, platform])).toMatchObject({ messages: final, lost: [] });
  });

  test("keep an edit in each chat of one message, if the bridge could not read the version of the other chat", async () => {
    const unread = batch([concealed("one", "withheld", { by: "me", sent: "10:01", chat: "yard" })]);
    const edit = batch([edited("one", changed, { by: "me", at: "10:05", files: ["new"] })]);
    expect(await plays([unread, linked(), joined("thread", "garden", "yard"), edit, platform])).toMatchObject({
      messages: [`bridge "${changed}" 10:01 me new`, `bridge "${changed}" 10:01 me new`],
      lost: [`${messageScope("yard")} message`],
    });
  });

  test("take no number of the log for the post, and an edit takes one", async () => {
    const edit = batch([edited("one", changed, { by: "me", at: "10:05", occurrence: "e1" })]);
    const outcome = await inOneLife((life) =>
      Effect.gen(function* () {
        yield* life.intake.posts(post(), current);
        yield* life.takes(linked());
        const first = { sequence: yield* life.sequence, hints: life.hints.length };
        yield* life.takes(edit);
        const second = { sequence: yield* life.sequence, hints: life.hints.length };
        yield* life.takes(edit);
        const heard = yield* life.sql`SELECT source, occurrence FROM change_occurrence`;
        return { first, second, again: yield* life.sequence, heard, held: yield* messages(life) };
      }),
    );
    expect(outcome).toEqual({ first: { sequence: 1, hints: 1 }, second: { sequence: 2, hints: 2 }, again: 2, heard: [{ source: "bridge", occurrence: "e1" }], held: [`post "${changed}" 10:00 me`] });
  });

  test("give way to a page that is newer than the edit, and to no other page", async () => {
    const edit = (words: string, time: string) => batch([edited("one", words, { by: "me", at: time })]);
    const answered = (...during: ReadonlyArray<BridgeNews>) =>
      inOneLife((life) =>
        Effect.gen(function* () {
          yield* life.intake.posts(post(), current);
          yield* life.takes(linked(), edit(changed, "10:05"));
          yield* TestClock.setTime(millis(now) + 60_000);
          yield* life.asks("q1");
          yield* life.takes(...during);
          yield* life.answers("q1", page([version("Newest harbour")], { since: "09:00", until: "11:00" }));
          return yield* messages(life);
        }),
      );
    expect(await answered()).toEqual(['bridge "Newest harbour" 10:01 me']);
    expect(await answered(edit("Later harbour", "10:09"))).toEqual(['bridge "Later harbour" 10:01 me']);
    expect(await answered(gap({ chat: "garden", kinds: ["MessageEdited"] }))).toEqual([`bridge "${changed}" 10:01 me`]);
  });
});

describe("a post and the platform's version under two ids", () => {
  const ways: ReadonlyArray<readonly [string, { readonly link: BridgeNews; readonly platform: BridgeNews; readonly alias: BridgeNews; readonly place: { readonly id?: string; readonly chat?: string; readonly by?: string } }]> = [
    ["the message", { link: linked({ id: "uno" }), platform, alias: joined("message", "one", "uno"), place: { id: "uno" } }],
    ["the chat", { link: linked({ thread: address("yard") }), platform, alias: joined("thread", "garden", "yard"), place: { chat: "yard" } }],
    ["the person", { link: linked(), platform: arrives(platforms, { by: "lid" }), alias: joined("person", "me", "lid"), place: {} }],
  ];
  const isPlatforms = ({ messages: held }: Played, words = platforms) => held.length === 1 && held[0]?.startsWith(`bridge "${words}" 10:01`) === true;
  const isStill = ({ open: left }: Played) => left.length === 0;

  for (const [what, { link, platform: arrived, alias: same, place }] of ways) {
    const { id = "one", chat, by = "me" } = place;
    const where = { ...(chat === undefined ? {} : { chat }) };

    test(`of ${what} end as one message of the platform in every order`, async () => {
      const played = await inEveryOrder({ link, platform: arrived, alias: same });
      expect(played.filter((one) => !isPlatforms(one) || !isStill(one) || one.words.includes("intake_post.content"))).toEqual([]);
    });

    test(`of ${what} keep an edit, or a gap says that it is missing`, async () => {
      const played = await inEveryOrder({ link, platform: arrived, alias: same, edit: batch([edited(id, changed, { by, at: "10:05", ...where })]) });
      const isKnown = (names: ReadonlyArray<string>) => {
        const isBehind = (event: string) => names.indexOf("edit") > names.indexOf(event);
        return isBehind("link") && (what !== "the person" || !isBehind("platform") || isBehind("alias"));
      };
      expect(played.filter((one) => !(isPlatforms(one, changed) || (isPlatforms(one) && one.lost.length > 0 && !isKnown(one.names))))).toEqual([]);
    });

    test(`of ${what} keep a reaction, or a gap says that it is missing`, async () => {
      const played = await inEveryOrder({ link, platform: arrived, alias: same, reaction: batch([reacted(id, "bo", "+", where)]) });
      expect(played.filter((one) => !(isPlatforms(one) && (one.messages[0]?.endsWith(" +") === true || one.lost.length > 0)))).toEqual([]);
    });
  }

  test("keep no words if the post goes away by itself", async () => {
    const played = await inEveryOrder({ link: linked({ id: "uno", contentState: "expiring" }), platform, alias: joined("message", "one", "uno") });
    expect(played.filter(({ messages: held, words }) => held.length !== 1 || !held[0]?.startsWith("bridge expiring 10:01") || words.length > 0)).toEqual([]);
  });

  test("of the message and of the person at once end as one message as soon as the message has one id", async () => {
    const played = await inEveryOrder({ link: linked({ id: "uno" }), platform: arrives(platforms, { by: "lid" }), alias: joined("message", "one", "uno") });
    expect(played.filter((one) => !isPlatforms(one))).toEqual([]);
  });

  test("leave a stranger's message beside a post without an author", async () => {
    const { messages: held } = await plays([linked({ id: "uno", authorId: null }), arrives("Somebody else", { by: "eve", isSelf: false }), joined("message", "one", "uno")]);
    expect(held).toEqual(['bridge "Somebody else" 10:01 eve', `post "${own}" 10:00 nobody`]);
  });

  test("take the files of an edit without their places, and a gap says so", async () => {
    const edit = batch([edited("uno", changed, { by: "me", at: "10:05", files: [{ id: "new", locator: "invented-key" }] })]);
    expect(await plays([linked({ id: "uno" }), edit, platform, joined("message", "one", "uno")])).toMatchObject({ messages: [`bridge "${changed}" 10:01 me new`], lost: [`${garden} message`] });
  });
});

describe("a post that no bridge names", () => {
  const later = (days: number, hours = 0) => TestClock.setTime(millis(now) + days * day + hours * 3_600_000);
  const lost = [`${garden} message`];

  for (const [when, lapses] of [
    ["at a sweep", (life: Life) => life.intake.lapses],
    ["at a start", (life: Life) => Effect.asVoid(life.intake.begins)],
  ] as const)
    test(`waits for seven days and then goes ${when} with one gap`, async () => {
      const outcome = await inOneLife((life) =>
        Effect.gen(function* () {
          yield* life.intake.posts(post(), current);
          yield* later(6, 23);
          yield* lapses(life);
          const early = yield* stateOf(life);
          yield* later(7);
          yield* lapses(life);
          const due = { ...(yield* stateOf(life)), words: yield* life.columns(own) };
          yield* life.takes(linked());
          yield* lapses(life);
          return { early, due, late: yield* stateOf(life) };
        }),
      );
      expect(outcome).toEqual({ early: { messages: [], open: ["w1 0"], lost: [] }, due: { messages: [], open: [], lost, words: [] }, late: { messages: [], open: [], lost } });
    });

  test("is not saved by a name that comes after seven days and before the sweep", async () => {
    const outcome = await inOneLife((life) =>
      Effect.gen(function* () {
        yield* life.intake.posts(post(), current);
        yield* later(7);
        yield* life.takes(linked());
        return yield* stateOf(life);
      }),
    );
    expect(outcome).toEqual({ messages: [], open: ["w1 0"], lost: [] });
  });

  test("leaves the range of an open question unproven when it goes", async () => {
    const proves = (lapses: boolean) =>
      inOneLife((life) =>
        Effect.gen(function* () {
          yield* life.intake.posts(post(), current);
          yield* later(7);
          yield* life.asks("q1");
          if (lapses) yield* life.intake.lapses;
          yield* life.answers("q1", page([text("zero", "Before", { sent: "09:30" })], { since: "09:00", until: "11:00" }));
          return yield* life.covers("garden", "09:00", "11:00");
        }),
      );
    expect([await proves(false), await proves(true)]).toEqual([true, false]);
  });

  test("leaves one gap at the next start if the provider took it, and its late name still saves it", async () => {
    const outcome = await onStore((starts) =>
      Effect.gen(function* () {
        yield* starts((life) => Effect.andThen(life.intake.posts(post(), current), life.intake.settles({ _tag: "Submitted", request })));
        const first = yield* starts(stateOf);
        const second = yield* starts(stateOf);
        yield* starts((life) => life.takes(linked()));
        return { first, second, late: yield* starts(stateOf) };
      }),
    );
    expect(outcome).toEqual({ first: { messages: [], open: ["w1 2"], lost }, second: { messages: [], open: ["w1 2"], lost }, late: { messages: [`post "${own}" 10:00 me`], open: [], lost } });
  });

  for (const [end, ends] of [
    ["seven days pass", (life: Life) => Effect.andThen(later(7), life.intake.lapses)],
    ["its chat is emptied", (life: Life) => life.takes(batch([emptied("ThreadCleared", "garden", { last: "08:00", occurrence: "d1" })]))],
  ] as const)
    test(`leaves a range proven when ${end} and its gap is older than the proof`, async () => {
      const outcome = await onStore((starts) =>
        Effect.gen(function* () {
          yield* starts((life) => Effect.andThen(life.intake.posts(post(), current), life.intake.settles({ _tag: "Submitted", request })));
          return yield* starts((life) =>
            Effect.gen(function* () {
              yield* TestClock.setTime(millis(now) + 60_000);
              yield* life.asks("q1");
              yield* life.answers("q1", page([version(platforms)], { since: "09:00", until: "11:00" }));
              const before = yield* life.covers("garden", "09:00", "11:00");
              yield* ends(life);
              return { before, after: yield* life.covers("garden", "09:00", "11:00"), open: yield* open(life), lost: yield* life.lost };
            }),
          );
        }),
      );
      expect(outcome).toEqual({ before: true, after: true, open: [], lost });
    });
});

describe("a post that waits while its chat is emptied", () => {
  const lost = [`${garden} message`];
  const link = linked({ timestamp: at("10:40") });
  const saved = [`post "${own}" 10:40 me`];
  const emptiedAs = (tag: "ThreadCleared" | "ThreadDeleted", chat = "garden", options: Parameters<typeof emptied>[2] = {}): Change => emptied(tag, chat, { last: "10:30", occurrence: `${tag} ${chat}`, ...options });
  const same = joined("thread", "garden", "yard");
  const ends: ReadonlyArray<readonly [string, ReadonlyArray<BridgeNews>]> = [
    ["a deleted chat", [batch([emptiedAs("ThreadDeleted")])]],
    ["an emptied chat", [batch([emptiedAs("ThreadCleared")])]],
    ["an emptied chat that keeps the starred messages", [batch([emptiedAs("ThreadCleared", "garden", { keepsStarred: true })])]],
    ["a deleted chat under its other known id", [same, batch([emptiedAs("ThreadDeleted", "yard")])]],
    ["a deleted chat under an id that is known later", [batch([emptiedAs("ThreadDeleted", "yard")]), same]],
    ["a deleted chat under an id that is known later and named first", [batch([emptiedAs("ThreadDeleted", "yard")]), joined("thread", "yard", "garden")]],
  ];
  for (const [what, events] of ends)
    test(`goes with ${what}, one gap stands, and its name saves nothing`, async () => {
      const early = await plays(events);
      expect({ open: early.open, words: early.words, lost: early.lost.filter((line) => line.startsWith(garden)) }).toEqual({ open: [], words: [], lost });
      const late = await plays([...events, link]);
      expect({ ...late, lost: late.lost.filter((line) => line.startsWith(garden)) }).toEqual({ messages: [], open: [], lost, words: [] });
    });

  test("stays if another chat is emptied", async () => {
    expect(await plays([batch([emptiedAs("ThreadDeleted", "yard")]), link])).toMatchObject({ messages: saved, open: [], lost: [] });
  });

  const again: ReadonlyArray<readonly [string, Change, "live" | "repair"]> = [
    ["arrives again", emptied("ThreadCleared", "garden", { last: "10:30" }), "live"],
    ["is repaired", emptied("ThreadCleared", "garden", { last: "10:30" }), "repair"],
    ["is repaired under its known id", emptiedAs("ThreadCleared"), "repair"],
    ["is repaired under its known id and keeps the starred messages", emptiedAs("ThreadCleared", "garden", { keepsStarred: true }), "repair"],
  ];
  for (const [what, change, source] of again)
    test(`stays if an older emptying ${what}`, async () => {
      const { messages: held, open: left } = await plays([batch([change], { source }), link], { before: [batch([change])] });
      expect({ held, left }).toEqual({ held: saved, left: [] });
    });

  test("stays if its chat was emptied before it under an id that is known later", async () => {
    const { messages: held, open: left } = await plays([same, link], { before: [batch([emptiedAs("ThreadCleared", "yard")])] });
    expect({ held, left }).toEqual({ held: saved, left: [] });
  });
});

describe("the text of a post that waits", () => {
  test("is refused by a store that cannot keep it", async () => {
    const outcome = await inOneLife((life) =>
      Effect.gen(function* () {
        yield* life.sql.unsafe(`CREATE TRIGGER planted BEFORE INSERT ON intake_post BEGIN SELECT RAISE(ABORT, 'planted'); END`);
        return { refused: yield* refusalOf(life.intake.posts(post(), current)), open: yield* open(life) };
      }),
    );
    expect(outcome).toEqual({ refused: "store", open: [] });
  });

  test("names no content of a file", () => {
    expect(JSON.parse(postContentOf(post(own).content))).toEqual({ text: own, mentions: [], attachments: [] });
  });
});
