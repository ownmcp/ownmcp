import { describe, expect, test } from "bun:test";
import { BridgeEvent, Change } from "@ownmcp.dev/bridge-sdk/connect";
import type { Page } from "@ownmcp.dev/bridge-sdk/history";
import { Alias, ThreadId } from "@ownmcp.dev/bridge-sdk/identity";
import { Message } from "@ownmcp.dev/bridge-sdk/message";
import type { SourceGap } from "@ownmcp.dev/mirror/changelog";
import type { EndedClaim, Marker, Recorded, SavedAlias, SavedEntity, Trace } from "@ownmcp.dev/mirror/intake";
import { DateTime, Schema } from "effect";
import { caseFiles, caseNamed, eventsOf, readCases } from "../../test/bridge/case-events.ts";
import { type Account, applyBounds, lacksProof, mayShow, type Question, type Saved, savedOf, takeAlias, takeChange, takeGap, type Taken } from "./intake-rows.ts";

const operation = { name: "list_rooms", effect: "read", input: {}, output: {}, entities: ["room"] } as const;

const account: Account = { platform: "invented", id: "account-1", capabilities: { messageIds: "account", operations: [operation] } };

const at = (time: string) => `2026-12-01T${time}:00.000Z`;

const address = (id: string) => ({ platform: account.platform, account: account.id, id });

const decodeChange = Schema.decodeUnknownSync(Change, { onExcessProperty: "error" });

const decodeMessage = Schema.decodeUnknownSync(Message, { onExcessProperty: "error" });

const decodeAlias = Schema.decodeUnknownSync(Alias);

const decodeEvent = Schema.decodeUnknownSync(BridgeEvent, { onExcessProperty: "error" });

interface Happened {
  readonly at?: string;
  readonly occurrence?: string;
}

const happened = ({ at: time, occurrence }: Happened) => ({ ...(time === undefined ? {} : { timestamp: at(time) }), ...(occurrence === undefined ? {} : { occurrence }) });

const files = (names: ReadonlyArray<string>) => names.map((id) => ({ id }));

const authorId = (by: string | null | undefined) => (by === undefined || by === null ? {} : { authorId: by });

interface Said {
  readonly chat?: string;
  readonly by?: string | null;
  readonly sent?: string;
  readonly files?: ReadonlyArray<string>;
}

const text = (id: string, words: string, { chat = "garden", by = "ada", sent = "10:00", files: names = [] }: Said = {}) =>
  decodeMessage({ id, thread: address(chat), timestamp: at(sent), contentState: "normal", author: { id: by, isSelf: false }, text: words, mentions: [], attachments: files(names) });

const hidden = (id: string, contentState: "expiring" | "view_once" | "withheld", { chat = "garden", by, sent = "10:00" }: Said = {}) => decodeMessage({ id, thread: address(chat), timestamp: at(sent), contentState, ...authorId(by) });

const created = (message: Message, { occurrence }: Happened = {}): Change => ({ ...decodeChange({ _tag: "MessageCreated", message: Schema.encodeSync(Message)(message), ...happened({ ...(occurrence === undefined ? {} : { occurrence }) }) }) });

const said = (id: string, words: string, options: Said & Happened = {}) => created(text(id, words, options), options);

const concealed = (id: string, state: "expiring" | "view_once" | "withheld", options: Said & Happened = {}) => created(hidden(id, state, options), options);

const edited = (messageId: string, words: string, { chat = "garden", by, files: names, ...when }: Said & Happened = {}) =>
  decodeChange({ _tag: "MessageEdited", thread: address(chat), messageId, ...authorId(by), ...happened(when), content: { text: words, mentions: [], ...(names === undefined ? {} : { attachments: files(names) }) } });

const deleted = (messageId: string, { chat = "garden", by, isChatNamed = true, ...when }: Said & Happened & { readonly isChatNamed?: boolean } = {}) =>
  decodeChange({ _tag: "MessageDeleted", messageId, ...(isChatNamed ? { thread: address(chat) } : {}), ...authorId(by), ...happened(when) });

const reacted = (messageId: string, userId: string | null, emoji: string, { chat = "garden", ...when }: Said & Happened = {}) => decodeChange({ _tag: "ReactionAdded", thread: address(chat), messageId, userId, emoji, ...happened(when) });

const unreacted = (messageId: string, userId: string | null, emoji?: string, { chat = "garden", ...when }: Said & Happened = {}) =>
  decodeChange({ _tag: "ReactionRemoved", thread: address(chat), messageId, userId, ...(emoji === undefined ? {} : { emoji }), ...happened(when) });

const chat = (id: string, name: string, when: Happened = {}) => decodeChange({ _tag: "ThreadUpdated", info: { thread: address(id), kind: "channel", name }, ...happened(when) });

const person = (id: string, name: string, when: Happened = {}) => decodeChange({ _tag: "PersonUpdated", person: { id, name, isSelf: false }, ...happened(when) });

const row = (key: string, name: string, when: Happened = {}) => decodeChange({ _tag: "RowObserved", entity: "room", key, row: { name }, ...happened(when) });

const rowGone = (key: string, when: Happened = {}) => decodeChange({ _tag: "RowRemoved", entity: "room", key, ...happened(when) });

const emptied = (_tag: "ThreadCleared" | "ThreadDeleted", id: string, { last, ...rest }: Happened & { readonly last?: string; readonly keepsStarred?: true } = {}) =>
  decodeChange({ _tag, thread: address(id), ...happened(rest), ...(last === undefined ? {} : { lastMessageAt: at(last) }), ...(rest.keepsStarred === undefined ? {} : { keepsStarred: true }) });

const alias = (kind: Alias["kind"], from: string, to: string) => decodeAlias({ kind, from, to, evidence: "event" });

type Table = SavedEntity & { readonly scope: string; readonly text: string | null; readonly author: string | null };

const decodeBody = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.JsonObject));

const listed = (value: Schema.Json | undefined): ReadonlyArray<Schema.Json> => (Array.isArray(value) ? value : []);

const fieldOf = (value: Schema.Json, key: string) => (typeof value === "object" && value !== null && !Array.isArray(value) ? Object.entries(value).find(([name]) => name === key)?.[1] : undefined);

const startDesk = (own: Account = account) => {
  const entities = new Map<string, Table>();
  const events = new Map<string, { readonly entity: string; readonly body: string | null }>();
  const left = new Set<string>();
  const markers = new Map<string, Marker>();
  const traces = new Map<string, Trace>();
  const aliases = new Map<string, SavedAlias>();
  const gaps: Array<SourceGap> = [];
  const ended: Array<EndedClaim> = [];
  let questions: ReadonlyMap<string, Question> = new Map();
  let clock = 0;

  const saved = (): Saved =>
    savedOf({
      entities: entities.values(),
      markers: markers.values(),
      traces: traces.values(),
      aliases: aliases.values(),
      occurrences: [...[...left].map((id): readonly [string, Recorded] => [id, "left"]), ...[...events.keys()].map((id): readonly [string, Recorded] => [id, "committed"])],
      questions,
    });

  const keep = (taken: Taken, changes = taken.changes) => {
    questions = taken.saved.questions;
    gaps.push(...taken.gaps);
    ended.push(...taken.ended);
    for (const change of changes) {
      const key = JSON.stringify([change.kind, change.id]);
      const { revision, occurrence } = change;
      if (revision === undefined || revision.epoch !== "bridge" || revision.number !== (entities.get(key)?.number ?? 0) + 1) throw new Error(`${key} got the revision ${JSON.stringify(revision)}`);
      if (occurrence !== undefined && events.has(occurrence)) throw new Error(`${occurrence} is saved already`);
      const body = change.removed ? null : change.body;
      entities.set(key, { kind: change.kind, id: change.id, number: revision.number, scope: change.scope, body, text: change.removed ? null : (change.text ?? null), author: change.removed ? null : (change.attribution.author?.id ?? null) });
      if (change.removed) for (const [id, event] of events) if (event.entity === key) events.set(id, { entity: key, body: null });
      if (occurrence !== undefined) events.set(occurrence, { entity: key, body });
    }
    for (const note of taken.notes) {
      switch (note._tag) {
        case "AliasSaved":
          aliases.set(JSON.stringify([note.alias.kind, note.alias.id]), note.alias);
          break;
        case "MarkerSaved":
          markers.set(JSON.stringify([note.marker.kind, note.marker.id]), note.marker);
          break;
        case "TraceSaved":
        case "TraceTaken": {
          const { what, id, thread, author } = note.trace;
          const key = JSON.stringify([what, id, thread, author]);
          if (note._tag === "TraceSaved") traces.set(key, note.trace);
          else traces.delete(key);
          break;
        }
        case "OccurrenceLeft":
          left.add(note.occurrence);
          break;
        case "OccurrenceCommitted":
          left.delete(note.occurrence);
      }
    }
    return taken;
  };

  const takes = (source: "live" | "repair" | "history", request?: string) => (...changes: ReadonlyArray<Change>) => {
    clock += 1;
    for (const change of changes) keep(takeChange(own, saved(), change, { source, request, at: clock }));
  };

  const shown = (kind: string) => [...entities.values()].filter((entity) => entity.kind === kind && entity.body !== null);

  const bodies = (kind: string) => shown(kind).map(({ body }) => decodeBody(body));

  return {
    live: takes("live"),
    repair: takes("repair"),
    history: takes("history"),
    alias: (kind: Alias["kind"], from: string, to: string) => {
      clock += 1;
      keep(takeAlias(saved(), alias(kind, from, to), clock));
    },
    gap: (gap: { readonly chat?: string; readonly kinds: ReadonlyArray<string>; readonly range?: { readonly from: string; readonly to: string } }) => {
      clock += 1;
      const event = decodeEvent({ _tag: "SyncGap", source: "live", changeKinds: gap.kinds, ...(gap.chat === undefined ? {} : { thread: address(gap.chat) }), ...(gap.range === undefined ? {} : { range: gap.range }) });
      if (event._tag === "SyncGap") keep(takeGap(own, saved(), event, clock));
    },
    play: (events: ReadonlyArray<BridgeEvent | Page>) => {
      for (const event of events) {
        clock += 1;
        if (event._tag === "Batch") for (const change of event.changes) keep(takeChange(own, saved(), change, { source: event.source, request: event.request, at: clock }));
        if (event._tag === "AliasFound") keep(takeAlias(saved(), event.alias, clock));
      }
    },
    asks: (request: string, thread = "garden") => {
      questions = new Map(questions).set(request, { thread: ThreadId.make(thread), isInDoubt: false, changed: [] });
    },
    answers: (request: string, ...messages: ReadonlyArray<Message>) => {
      takes("history", request)(...messages.map((message) => created(message)));
      const isInDoubt = questions.get(request)?.isInDoubt;
      const rest = new Map(questions);
      rest.delete(request);
      questions = rest;
      return { isInDoubt, rows: messages.filter((message) => mayShow(saved(), message)).map(({ id }): string => id) };
    },
    shows: (message: Message) => mayShow(saved(), message),
    endsAfterItsFirstWrite: (change: Change) => {
      clock += 1;
      const taken = takeChange(own, saved(), change, { source: "live", at: clock });
      keep(taken, taken.changes.slice(0, 1));
    },
    starts: () => {
      clock += 1;
      questions = new Map();
      keep(applyBounds(saved(), clock));
    },
    messages: () =>
      bodies("message").map((body) => {
        const signs = listed(body["reactions"]).map((one) => `${fieldOf(one, "emoji")} ${fieldOf(one, "userId") ?? "nobody"}`);
        const names = listed(body["attachments"]).map((file) => fieldOf(file, "id"));
        const words = body["contentState"] === "normal" ? body["text"] : `(${body["contentState"]})`;
        return [`${body["id"]} in ${fieldOf(body["thread"] ?? null, "id")}: ${words}`, ...names.map((name) => `file ${name}`), ...signs].join(", ");
      }),
    things: (kind: string) => bodies(kind).map((body) => `${fieldOf(body["thread"] ?? null, "id") ?? body["key"] ?? body["id"]}: ${body["name"] ?? fieldOf(body["row"] ?? null, "name")}`),
    gaps: () => gaps.map(({ scope, kinds }) => `${scope ?? "anywhere"} ${kinds.join(" ")}`),
    lost: () => gaps,
    ended: () => ended.map(({ threads, at: time }) => `${threads?.join(" and ") ?? "every chat"}${time === null ? "" : ` at ${DateTime.formatIso(time).slice(11, 16)}`}`),
    traces: () => [...traces.values()].map(({ what, id, thread, author }) => [what, id, thread, author].join(" ").trim()),
    markers: () => markers,
    table: () => [...entities.values()],
    events: () => [...events.keys()],
    left: () => [...left],
    holds: (words: string) => JSON.stringify([[...entities.values()], [...events.values()], [...traces.values()], [...markers.values()], gaps]).includes(words),
  };
};

const inChat = (id: string) => `message{"thread":"${id}"} message`;

describe("a message has one place in the mirror", () => {
  test("two chats with a message 5 have two rows in two scopes", () => {
    const desk = startDesk();
    desk.live(said("5", "Seeds", { chat: "garden" }), said("5", "Bread", { chat: "kitchen" }));
    expect(desk.table().map(({ kind, id, scope, text: words, author }) => ({ kind, id, scope, words, author }))).toEqual([
      { kind: "message", id: '["5","garden"]', scope: 'message{"thread":"garden"}', words: "Seeds", author: "ada" },
      { kind: "message", id: '["5","kitchen"]', scope: 'message{"thread":"kitchen"}', words: "Bread", author: "ada" },
    ]);
  });

  test("ids of 64 bits that differ in the last digit stay apart", async () => {
    const desk = startDesk();
    desk.play(await caseNamed("threema/cases.json", "ids-with-64-bits", account));
    expect(desk.messages()).toEqual(["9007199254740993 in INVENTD2: The first of two numbers, 🍅 INVENTD2", "9007199254740992 in INVENTD2: The second of two numbers"]);
    expect(desk.table().map(({ id }) => id)).toEqual(['["9007199254740993","INVENTD2"]', '["9007199254740992","INVENTD2"]']);
  });

  test("a message keeps every field that the bridge gave", () => {
    const desk = startDesk();
    const message = { id: "m1", thread: address("garden"), timestamp: at("10:00"), contentState: "normal", author: { id: "ada", name: "Ada", isSelf: false }, text: "Hi @bo", mentions: [{ kind: "user", id: "bo", start: 3, end: 6, isSelf: false }], replyTo: { messageId: "m0" }, attachments: [{ id: "f1", name: "plan.pdf", size: 9 }] };
    desk.live(created(decodeMessage(message)));
    expect(desk.table().map(({ body }) => decodeBody(body))).toEqual([{ ...message, reactions: [], editedAt: null, filesAt: null }]);
  });

  test("the values of a row can be searched, and the names of its fields cannot", () => {
    const desk = startDesk();
    desk.live(decodeChange({ _tag: "RowObserved", entity: "room", key: "r1", row: { title: "Greenhouse", plan: { days: ["Monday", 2, null], open: true } } }));
    expect(desk.table().map(({ id, scope, text: words }) => ({ id, scope, words }))).toEqual([{ id: "r1", scope: "room", words: "Greenhouse\nMonday" }]);
  });

  test("a chat is found by its name and topic, and a person by nothing", () => {
    const desk = startDesk();
    desk.live(decodeChange({ _tag: "ThreadUpdated", info: { thread: address("garden"), kind: "channel", name: "Garden", topic: "Seeds and soil" } }), person("ada", "Ada"));
    expect(desk.table().map(({ kind, id, scope, text: words }) => ({ kind, id, scope, words }))).toEqual([
      { kind: "thread", id: "garden", scope: "thread", words: "Garden\nSeeds and soil" },
      { kind: "person", id: "ada", scope: "person", words: "" },
    ]);
  });

  test("a message without readable text has no search text and names its author", () => {
    const desk = startDesk();
    desk.live(concealed("m1", "withheld", { by: "ada" }), concealed("m2", "view_once"));
    expect(desk.table().map(({ text: words, author }) => ({ words, author }))).toEqual([{ words: "", author: "ada" }, { words: "", author: null }]);
  });

  test("every step of the shipped cases is an event of the contract", async () => {
    for (const file of caseFiles) for (const one of await readCases(file)) expect(() => eventsOf(one, account), `${file} ${one.id}`).not.toThrow();
  });
});

type Play = (desk: ReturnType<typeof startDesk>) => void;

interface Expected {
  readonly messages?: ReadonlyArray<string>;
  readonly threads?: ReadonlyArray<string>;
  readonly rooms?: ReadonlyArray<string>;
  readonly gaps?: ReadonlyArray<string>;
}

const plays = (rows: ReadonlyArray<readonly [string, Play, Expected]>) => {
  for (const [title, play, { messages = [], threads = [], rooms = [], gaps = [] }] of rows)
    test(title, () => {
      const desk = startDesk();
      play(desk);
      expect({ messages: desk.messages(), threads: desk.things("thread"), rooms: desk.things("room"), gaps: desk.gaps() }).toEqual({ messages: [...messages], threads: [...threads], rooms: [...rooms], gaps: [...gaps] });
    });
};

const first = "m1 in garden: First";

describe("a message arrives", () => {
  plays([
    ["under a trace of its deletion it is left out", (desk) => { desk.live(deleted("m1")); desk.live(said("m1", "First")); desk.repair(said("m1", "First")); desk.history(said("m1", "First")); }, {}],
    ["at the time up to which its chat was emptied it is left out", (desk) => { desk.live(emptied("ThreadCleared", "garden", { at: "10:00" })); desk.live(said("m1", "First")); desk.history(said("m1", "First")); desk.repair(said("m1", "First")); }, {}],
    ["with the id of another member it is left out with a gap", (desk) => desk.live(said("m1", "First"), said("m1", "Second", { by: "bo" })), { messages: [first], gaps: [inChat("garden")] }],
    ["with the id of another member's message without a key it is left out with a gap", (desk) => desk.live(concealed("m1", "withheld", { by: "ada" }), said("m1", "Second", { by: "bo" })), { messages: ["m1 in garden: (withheld)"], gaps: [inChat("garden")] }],
    ["for the first time it is stored in each state", (desk) => desk.live(said("m1", "First"), concealed("m2", "withheld"), concealed("m3", "expiring"), concealed("m4", "view_once")), { messages: [first, "m2 in garden: (withheld)", "m3 in garden: (expiring)", "m4 in garden: (view_once)"] }],
    ["as a text after it was gone it is left out", (desk) => { desk.live(concealed("m1", "view_once", { by: "ada" }), concealed("m2", "expiring", { by: "ada" })); desk.live(said("m1", "First"), said("m2", "Second")); desk.history(said("m1", "First")); desk.repair(said("m2", "Second")); desk.asks("q"); desk.answers("q", text("m1", "First"), text("m2", "Second")); }, { messages: ["m1 in garden: (view_once)", "m2 in garden: (expiring)"] }],
    ["as a text that expires it empties a saved text and one without a key", (desk) => desk.live(said("m1", "First"), concealed("m1", "expiring", { by: "ada" }), concealed("m2", "withheld", { by: "ada" }), concealed("m2", "view_once", { by: "ada" })), { messages: ["m1 in garden: (expiring)", "m2 in garden: (view_once)"] }],
    ["without a key it changes no saved text", (desk) => desk.live(said("m1", "First"), concealed("m1", "withheld", { by: "ada" })), { messages: [first] }],
    ["with a late key it brings the text", (desk) => desk.live(concealed("m1", "withheld", { by: "ada" }), said("m1", "First")), { messages: [first] }],
    ["without an author beside a text with one it is left out with a gap", (desk) => desk.live(said("m1", "First"), said("m1", "Second", { by: null })), { messages: [first], gaps: [inChat("garden")] }],
    ["without an author but with the same text it leaves no gap", (desk) => desk.live(said("m1", "First", { files: ["f1"] }), said("m1", "First", { by: null, files: ["f1"] })), { messages: [`${first}, file f1`] }],
    ["in the page of an open question it replaces the text and keeps the reactions", (desk) => { desk.live(said("m1", "First"), reacted("m1", "bo", "👍")); desk.asks("q"); desk.answers("q", text("m1", "Newer", { files: ["f1"] })); }, { messages: ["m1 in garden: Newer, file f1, 👍 bo"] }],
    ["in a page after an edit since the question it changes nothing", (desk) => { desk.live(said("m1", "First")); desk.asks("q"); desk.live(edited("m1", "Edited", { at: "10:05" })); desk.answers("q", text("m1", "First")); }, { messages: ["m1 in garden: Edited"] }],
    ["in a page after an older edit that was left out it replaces the text", (desk) => { desk.live(said("m1", "First"), edited("m1", "Edited", { at: "10:05" })); desk.asks("q"); desk.live(edited("m1", "Older", { at: "10:01" })); desk.answers("q", text("m1", "Newest")); }, { messages: ["m1 in garden: Newest"] }],
    ["in the page of a question in doubt it replaces no text and adds a message", (desk) => { desk.live(said("m1", "First")); desk.asks("q"); desk.gap({ chat: "garden", kinds: ["MessageEdited"] }); desk.answers("q", text("m1", "Older"), text("m2", "Second")); }, { messages: [first, "m2 in garden: Second"], gaps: [inChat("garden")] }],
    ["from any other source it replaces no text", (desk) => { desk.live(said("m1", "First")); desk.live(said("m1", "Other")); desk.repair(said("m1", "Other")); desk.history(said("m1", "Other")); }, { messages: [first] }],
  ]);

  test("a text that goes is in no table", () => {
    for (const state of ["view_once", "expiring"] as const) {
      const desk = startDesk();
      desk.live(said("m1", "Secret words", { occurrence: "sent" }), edited("m1", "Secret edit", { occurrence: "edit" }), concealed("m1", state, { by: "ada", occurrence: "gone" }));
      expect({ messages: desk.messages(), isHeld: desk.holds("Secret"), author: desk.table()[0]?.author, events: desk.events() }).toEqual({ messages: [`m1 in garden: (${state})`], isHeld: false, author: "ada", events: ["sent", "edit", "gone"] });
    }
  });

  test("a message without readable text ends the claims over its own time alone", () => {
    const desk = startDesk();
    desk.live(said("m1", "First"));
    desk.live(concealed("m1", "withheld"));
    expect(desk.ended()).toEqual([]);
    desk.live(concealed("m2", "withheld", { sent: "10:07" }));
    expect(desk.ended()).toEqual(["garden at 10:07"]);
  });
});

describe("a message changes", () => {
  plays([
    ["an edited text survives the same message from every source", (desk) => { desk.live(said("m1", "First"), edited("m1", "Edited", { at: "10:05" })); desk.live(said("m1", "First")); desk.history(said("m1", "First")); }, { messages: ["m1 in garden: Edited"] }],
    ["an edit without a list keeps the files", (desk) => desk.live(said("m1", "First", { files: ["f1"] }), edited("m1", "Edited")), { messages: ["m1 in garden: Edited, file f1"] }],
    ["an edit with an empty list takes the files away", (desk) => desk.live(said("m1", "First", { files: ["f1"] }), edited("m1", "Edited", { files: [] })), { messages: ["m1 in garden: Edited"] }],
    ["an edit older than a timed one stays out, also behind one without a time", (desk) => desk.live(said("m1", "First"), edited("m1", "At five", { at: "10:05" }), edited("m1", "Without a time"), edited("m1", "At one", { at: "10:01" })), { messages: ["m1 in garden: Without a time"] }],
    ["the last of two edits of one second wins", (desk) => desk.live(said("m1", "First"), edited("m1", "One", { at: "10:05" }), edited("m1", "Two", { at: "10:05" })), { messages: ["m1 in garden: Two"] }],
    [
      "text and files each keep their own latest time",
      (desk) => {
        const changes = [said("m1", "First", { files: ["f1"] }), edited("m1", "At one", { at: "10:01", files: [] }), edited("m1", "At five", { at: "10:05" })];
        desk.live(...changes);
        for (const change of changes) {
          desk.repair(change);
          expect(desk.messages()).toEqual(["m1 in garden: At five"]);
        }
        desk.live(edited("m1", "At three", { at: "10:03", files: ["f2"] }));
      },
      { messages: ["m1 in garden: At five, file f2"] },
    ],
    ["the same emoji twice from nobody is one reaction, and a named person takes back only their own", (desk) => desk.live(said("m1", "First"), reacted("m1", null, "👍"), reacted("m1", null, "👍"), reacted("m1", "bo", "👍"), reacted("m1", "bo", "🍅"), unreacted("m1", "bo")), { messages: [`${first}, 👍 nobody`] }],
    ["a person takes back under a second id what they gave under the first", (desk) => { desk.live(said("m1", "First"), reacted("m1", "bo", "👍")); desk.alias("person", "bo", "bo-hidden"); desk.live(unreacted("m1", "bo-hidden", "👍")); }, { messages: [first] }],
    ["one of two people takes a reaction back", (desk) => desk.live(said("m1", "First"), reacted("m1", "bo", "👍"), reacted("m1", "cy", "👍"), unreacted("m1", "bo", "👍")), { messages: [`${first}, 👍 cy`] }],
    ["an edit and a reaction leave a text alone that is gone", (desk) => desk.live(concealed("m1", "view_once"), edited("m1", "Edited"), reacted("m1", "bo", "👍")), { messages: ["m1 in garden: (view_once)"] }],
  ]);

  test("a reaction that is taken back and repeated is one reaction and three events", async () => {
    for (const [file, id, by] of [["every-platform.json", "message-4 in chat-1", "person-2"], ["whatsapp/cases.json", "3EB0000000000000000001 in 12025550102@s.whatsapp.net", "12025550102@s.whatsapp.net"]] as const) {
      const [messageId = "", thread = ""] = id.split(" in ");
      const desk = startDesk();
      desk.live(said(messageId, "First", { chat: thread }));
      desk.play(await caseNamed(file, "reaction-taken-back-and-repeated", account));
      desk.live(reacted(messageId, by, "👍", { chat: thread, occurrence: "once more" }));
      expect(desk.messages()).toEqual([`${id}: First, 👍 ${by}`]);
      expect(desk.events()).toEqual(file === "whatsapp/cases.json" ? ["3A0000000000000081", "3A0000000000000082", "3A0000000000000083", "once more"] : ["once more"]);
    }
  });
});

describe("a change finds no readable message", () => {
  test("an edit of an unknown message leaves a trace and no row, and its time holds back an older edit", async () => {
    const desk = startDesk();
    desk.play(await caseNamed("every-platform.json", "message-edited", account));
    expect({ rows: desk.table(), traces: desk.traces() }).toEqual({ rows: [], traces: ["missed message-1 chat-1"] });
    desk.live(said("message-1", "First", { chat: "chat-1" }), edited("message-1", "Older", { chat: "chat-1", at: "10:04" }));
    expect({ messages: desk.messages(), gaps: desk.gaps(), traces: desk.traces() }).toEqual({ messages: ["message-1 in chat-1: First"], gaps: [inChat("chat-1")], traces: [] });
  });

  plays([
    ["an edit of a message without a key holds back an older edit once the text is there", (desk) => desk.live(concealed("m1", "withheld"), edited("m1", "Edited", { at: "10:05" }), said("m1", "First"), edited("m1", "Older", { at: "10:04" })), { messages: [first], gaps: [inChat("garden")] }],
    ["a page asked for after a missed edit leaves no gap", (desk) => { desk.live(edited("m1", "Edited", { at: "10:05" })); desk.asks("q"); desk.answers("q", text("m1", "Edited")); desk.live(edited("m1", "Older", { at: "10:04" })); }, { messages: ["m1 in garden: Edited"] }],
    ["a page asked for before a missed edit leaves a gap", (desk) => { desk.asks("q"); desk.live(edited("m1", "Edited", { at: "10:05" })); desk.answers("q", text("m1", "First")); }, { messages: [first], gaps: [inChat("garden")] }],
    ["a page asked for after a missed reaction leaves a gap", (desk) => { desk.live(reacted("m1", "bo", "👍")); desk.asks("q"); desk.answers("q", text("m1", "First")); }, { messages: [first], gaps: [inChat("garden")] }],
    ["of two missed edits the later time counts", (desk) => desk.live(edited("m1", "At five", { at: "10:05" }), edited("m1", "At one", { at: "10:01" }), said("m1", "First"), edited("m1", "At three", { at: "10:03" })), { messages: [first], gaps: [inChat("garden")] }],
    ["the missed edit of another member gives a message nothing", (desk) => desk.live(edited("m1", "Edited", { at: "10:05", by: "bo" }), said("m1", "First"), edited("m1", "Edited here", { at: "10:01", by: "ada" })), { messages: ["m1 in garden: Edited here"] }],
  ]);
});

describe("a message is deleted", () => {
  plays([
    ["an edit and a deletion by another member leave it with a gap each", (desk) => { desk.live(said("m1", "First")); desk.live(edited("m1", "Edited", { by: "bo" })); desk.live(deleted("m1", { by: "bo" })); }, { messages: [first], gaps: [inChat("garden"), inChat("garden")] }],
    ["a deletion under the hidden id holds after the alias of the person", (desk) => { desk.live(deleted("m1", { by: "ada-hidden" })); desk.alias("person", "ada", "ada-hidden"); desk.history(said("m1", "First")); }, {}],
    ["a false deletion does not take the place of the real one", (desk) => { desk.live(deleted("m1", { by: "bo" }), deleted("m1", { by: "ada" })); desk.history(said("m1", "First")); }, {}],
    ["a message of nobody under a trace with an author is left out with a gap", (desk) => { desk.live(deleted("m1", { by: "ada" })); desk.history(said("m1", "First", { by: null })); }, { gaps: [inChat("garden")] }],
    ["the message of another member under that trace is saved", (desk) => desk.live(deleted("m1", { by: "bo" }), said("m1", "First")), { messages: [first] }],
    ["a deletion by an author reaches a message without a key that names nobody", (desk) => desk.live(concealed("m1", "withheld"), deleted("m1", { by: "ada" })), {}],
    ["a text of nobody stays with a gap if the deletion names an author", (desk) => desk.live(said("m1", "First", { by: null }), deleted("m1", { by: "ada" })), { messages: [first], gaps: [inChat("garden")] }],
    ["without a chat it reaches the one row with the id", (desk) => desk.live(said("m1", "First"), deleted("m1", { isChatNamed: false }), said("m1", "First")), {}],
    ["without a chat it deletes nothing if two chats have the id", (desk) => desk.live(said("m1", "First"), said("m1", "Other", { chat: "kitchen" }), deleted("m1", { isChatNamed: false })), { messages: [first, "m1 in kitchen: Other"], gaps: ["anywhere message"] }],
    ["under a second id that later means two chats it keeps the message away with a gap", (desk) => { desk.live(deleted("old")); desk.alias("message", "old", "new"); desk.live(said("new", "Other", { chat: "kitchen" }), said("new", "First")); }, { messages: ["new in kitchen: Other"], gaps: [inChat("garden")] }],
    ["under a second id that turns out to mean two chats it leaves a gap beside the message", (desk) => { desk.live(deleted("old"), said("new", "First"), said("new", "Other", { chat: "kitchen" })); desk.alias("message", "old", "new"); }, { messages: [first.replace("m1", "new"), "new in kitchen: Other"], gaps: [inChat("garden")] }],
    ["under a second id that means two chats it deletes nothing and leaves a gap", (desk) => { desk.live(said("old", "First"), said("old", "Other", { chat: "kitchen" })); desk.alias("message", "old", "new"); desk.live(deleted("new")); }, { messages: ["old in garden: First", "old in kitchen: Other"], gaps: [inChat("garden")] }],
  ]);

  test("nothing of a deleted message is left in a table", () => {
    const desk = startDesk();
    desk.live(said("m1", "Secret words", { occurrence: "sent" }), reacted("m1", "bo", "👍", { occurrence: "liked" }), deleted("m1", { occurrence: "gone" }));
    expect({ isHeld: desk.holds("Secret"), rows: desk.messages(), events: desk.events() }).toEqual({ isHeld: false, rows: [], events: ["sent", "liked", "gone"] });
  });

  test("a deletion of an unknown message leaves a trace without a row", () => {
    const desk = startDesk();
    desk.live(deleted("m1", { isChatNamed: false, occurrence: "gone" }));
    expect({ rows: desk.table(), traces: desk.traces(), left: desk.left(), events: desk.events() }).toEqual({ rows: [], traces: ["deleted m1"], left: ["gone"], events: [] });
  });
});

describe("a known message comes from somebody else", () => {
  plays([
    ["a text that can be seen once and names nobody empties the saved one without a gap", (desk) => desk.live(said("m1", "First"), concealed("m1", "view_once")), { messages: ["m1 in garden: (view_once)"] }],
    ["a text that expires and names nobody empties the saved one without a gap", (desk) => desk.live(said("m1", "First"), concealed("m1", "expiring")), { messages: ["m1 in garden: (expiring)"] }],
    ["a text that can be seen once empties a saved one of nobody without a gap", (desk) => desk.live(said("m1", "First", { by: null }), concealed("m1", "view_once", { by: "ada" })), { messages: ["m1 in garden: (view_once)"] }],
    ["a message without a key leaves a saved text of nobody without a gap", (desk) => desk.live(said("m1", "First", { by: null }), concealed("m1", "withheld", { by: "ada" })), { messages: [first] }],
    ["a text of nobody for a message without a key of a member is left out with a gap", (desk) => desk.live(concealed("m1", "withheld", { by: "ada" }), said("m1", "First", { by: null })), { messages: ["m1 in garden: (withheld)"], gaps: [inChat("garden")] }],
  ]);

  test("a late text gives a message without an author its author, whose deletion then takes it", () => {
    const desk = startDesk();
    desk.live(concealed("m1", "withheld"), said("m1", "First"));
    expect(desk.table().map(({ text: words, author }) => ({ words, author }))).toEqual([{ words: "First", author: "ada" }]);
    desk.live(deleted("m1", { by: "ada" }));
    expect({ messages: desk.messages(), gaps: desk.gaps() }).toEqual({ messages: [], gaps: [] });
  });
});

describe("a chat is emptied", () => {
  plays([
    ["the messages up to its last one go, and a later one stays", (desk) => { desk.live(chat("garden", "Garden"), said("m1", "First"), said("m2", "At the bound", { sent: "10:05" }), said("m3", "Later", { sent: "10:06" })); desk.live(emptied("ThreadCleared", "garden", { last: "10:05", at: "11:00" })); desk.repair(emptied("ThreadCleared", "garden", { last: "10:05", at: "11:00" })); }, { messages: ["m3 in garden: Later"], threads: ["garden: Garden"] }],
    ["an earlier bound does not take the place of a later one", (desk) => { desk.live(emptied("ThreadCleared", "garden", { at: "10:05" }), emptied("ThreadCleared", "garden", { at: "10:01" })); desk.history(said("m1", "First", { sent: "10:03" })); }, {}],
    ["with starred messages kept nothing goes, and a gap says so", (desk) => { desk.live(said("m1", "First"), emptied("ThreadCleared", "garden", { at: "10:05", keepsStarred: true })); desk.live(said("m2", "Second", { sent: "10:01" })); }, { messages: [first, "m2 in garden: Second"], gaps: [inChat("garden")] }],
    ["a deletion of the chat without a time deletes nothing and leaves two gaps", (desk) => desk.live(chat("garden", "Garden"), said("m1", "First"), emptied("ThreadDeleted", "garden")), { messages: [first], threads: ["garden: Garden"], gaps: [inChat("garden"), "thread thread"] }],
    ["a deletion older than the row of the chat takes its messages alone", (desk) => desk.live(chat("garden", "Garden", { at: "10:10" }), said("m1", "First"), emptied("ThreadDeleted", "garden", { at: "10:05" })), { threads: ["garden: Garden"] }],
    ["a deletion takes the rows and the messages under both ids of the chat", (desk) => { desk.live(chat("garden", "Garden"), chat("garden-hidden", "Garden"), said("m1", "First"), said("m2", "Second", { chat: "garden-hidden" })); desk.alias("thread", "garden", "garden-hidden"); desk.live(emptied("ThreadDeleted", "garden", { at: "10:05" })); desk.history(said("m3", "Third", { chat: "garden-hidden" })); }, {}],
  ]);

  test("the first write of a deleted chat has its occurrence", () => {
    const desk = startDesk();
    desk.live(chat("garden", "Garden"), said("m1", "First"));
    const { changes } = takeChange(account, savedOf({ entities: desk.table() }), emptied("ThreadDeleted", "garden", { at: "10:05", occurrence: "gone" }), { source: "live", at: 9 });
    expect(changes.map(({ kind, removed, occurrence }) => ({ kind, removed, occurrence }))).toEqual([{ kind: "thread", removed: true, occurrence: "gone" }, { kind: "message", removed: true, occurrence: undefined }]);
  });
});

const things = [
  ["a chat", (name: string, when?: Happened) => chat("garden", name, when), (when: Happened) => emptied("ThreadDeleted", "garden", { last: "09:00", ...when }), "thread", "garden"],
  ["a row of the bridge", (name: string, when?: Happened) => row("r1", name, when), (when: Happened) => rowGone("r1", when), "room", "r1"],
] as const;

for (const [what, update, removal, kind, id] of things)
  describe(`${what} changes`, () => {
    const isAt = (title: string, play: Play, names: ReadonlyArray<string>, gaps: ReadonlyArray<string> = []) =>
      test(title, () => {
        const desk = startDesk();
        play(desk);
        expect({ names: desk.things(kind), gaps: desk.gaps() }).toEqual({ names: names.map((name) => `${id}: ${name}`), gaps: [...gaps] });
      });

    for (const source of ["live", "repair", "history"] as const) isAt(`the first update from ${source} is stored`, (desk) => desk[source](update("One")), ["One"]);
    isAt("an update from history changes nothing", (desk) => { desk.live(update("One")); desk.history(update("Two", { at: "11:00" })); }, ["One"]);
    isAt("an update from history brings nothing back", (desk) => { desk.live(update("One"), removal({ at: "10:05" })); desk.history(update("Two", { at: "11:00" })); }, []);
    isAt("a newer update replaces the row, and an older one is left out", (desk) => desk.live(update("One", { at: "10:05" }), update("Two", { at: "10:06" }), update("Three", { at: "10:01" })), ["Two"]);
    isAt("an update of the same time counts as newer", (desk) => desk.live(update("One", { at: "10:05" }), update("Two", { at: "10:05" })), ["Two"]);
    isAt("an update without a time counts, and the time before it is forgotten", (desk) => desk.live(update("One", { at: "10:05" }), update("Two"), update("Three", { at: "10:01" })), ["Three"]);
    isAt("a removal takes the row, and an older one does not", (desk) => { desk.live(update("One", { at: "10:05" }), removal({ at: "10:01" })); expect(desk.things(kind)).toEqual([`${id}: One`]); desk.live(removal({ at: "10:05" })); }, []);
    isAt("an update older than the removal is left out", (desk) => { desk.live(removal({ at: "10:05" })); desk.live(update("One", { at: "10:01" })); desk.repair(update("One", { at: "10:01" })); }, []);
    isAt("a live update that is not older brings the row back", (desk) => desk.live(update("One"), removal({ at: "10:05" }), update("Two", { at: "10:05" })), ["Two"]);
    isAt("a live update without a time brings the row back", (desk) => desk.live(update("One"), removal({ at: "10:05" }), update("Two")), ["Two"]);
    isAt("a repair with a later time brings the row back", (desk) => { desk.live(update("One"), removal({ at: "10:05" })); desk.repair(update("Two", { at: "10:06" })); }, ["Two"]);
    isAt("a repair with the time of the removal leaves it away with a gap", (desk) => { desk.live(update("One"), removal({ at: "10:05" })); desk.repair(update("Two", { at: "10:05" })); }, [], [`${kind} ${kind}`]);
    isAt("a repair without a time leaves it away with a gap", (desk) => { desk.live(update("One"), removal({ at: "10:05" })); desk.repair(update("Two")); }, [], [`${kind} ${kind}`]);
    isAt("after a removal without a time no repair brings it back, also behind a second one", (desk) => { desk.live(update("One"), removal({})); desk.repair(update("Two", { at: "10:06" })); desk.live(removal({ at: "10:07" })); desk.repair(update("Three", { at: "10:08" })); }, [], [`${kind} ${kind}`, `${kind} ${kind}`]);
    isAt("a row that came back starts with its own time", (desk) => desk.live(update("One"), removal({ at: "10:05" }), update("Two"), update("Three", { at: "10:01" })), ["Three"]);
    isAt("a second removal without a time keeps the time of the first", (desk) => desk.live(removal({ at: "10:05" }), removal({}), update("One", { at: "10:00" })), []);

    test("a removal of something unknown leaves a marker, and each change counts one further", () => {
      const desk = startDesk();
      desk.live(removal({ at: "10:05" }));
      expect(desk.table().map(({ kind: of, body, number }) => ({ of, body, number }))).toEqual([{ of: kind, body: null, number: 1 }]);
      desk.live(update("Two", { at: "10:06" }), removal({ at: "10:07" }), update("Three", { at: "10:08" }));
      expect(desk.table().map(({ number }) => number)).toEqual([4]);
      expect([...desk.markers().values()].map(({ removedAt, isUnsure }) => ({ removedAt, isUnsure }))).toEqual([{ removedAt: null, isUnsure: false }]);
    });
  });

describe("a person changes", () => {
  test("history leaves the saved name, and an update reaches the rows of both ids", () => {
    const desk = startDesk();
    desk.live(person("ada", "Ada"), person("ada-hidden", "A."));
    desk.history(person("ada", "Old"));
    expect(desk.things("person")).toEqual(["ada: Ada", "ada-hidden: A."]);
    desk.alias("person", "ada", "ada-hidden");
    desk.live(person("ada-hidden", "Ada L."));
    expect({ people: desk.things("person"), gaps: desk.gaps() }).toEqual({ people: ["ada: Ada L.", "ada-hidden: Ada L."], gaps: [] });
  });
});

describe("two ids are one", () => {
  plays([
    ["two rows with two texts stay, with a gap", (desk) => { desk.live(said("m1", "First"), said("m2", "Second")); desk.alias("message", "m1", "m2"); }, { messages: [first, "m2 in garden: Second"], gaps: [inChat("garden")] }],
    ["two rows with one text stay without a gap", (desk) => { desk.live(said("m1", "First", { files: ["f1"] }), said("m2", "First", { files: ["f1"] })); desk.alias("message", "m1", "m2"); }, { messages: [`${first}, file f1`, "m2 in garden: First, file f1"] }],
    ["two chats with two names stay, with a gap", (desk) => { desk.live(chat("garden", "Garden"), chat("yard", "Yard")); desk.alias("thread", "garden", "yard"); }, { threads: ["garden: Garden", "yard: Yard"], gaps: ["thread thread"] }],
    ["an edit under the other id, then the alias of the person, leaves the text with a gap", (desk) => { desk.live(said("m1", "First"), edited("m1", "Edited", { by: "ada-hidden", at: "10:05" })); desk.alias("person", "ada", "ada-hidden"); }, { messages: [first], gaps: [inChat("garden")] }],
    ["a deletion under the other id takes the message once the alias arrives", (desk) => { desk.live(said("m1", "First"), deleted("m1", { by: "ada-hidden" })); desk.alias("person", "ada", "ada-hidden"); }, { gaps: [inChat("garden")] }],
    ["an edit under the other id before the message leaves a gap once the alias arrives", (desk) => { desk.live(edited("m1", "Edited", { by: "ada-hidden", at: "10:05" }), said("m1", "First")); desk.alias("person", "ada", "ada-hidden"); desk.live(edited("m1", "Older", { by: "ada", at: "10:01" })); }, { messages: [first], gaps: [inChat("garden")] }],
    ["a deletion under the other id before the message takes it once the alias arrives", (desk) => { desk.live(deleted("m1", { by: "ada-hidden" }), said("m1", "First")); desk.alias("person", "ada", "ada-hidden"); }, {}],
    ["over two steps they are one group", (desk) => { desk.live(said("m1", "First")); desk.alias("message", "m1", "m2"); desk.alias("message", "m3", "m4"); desk.alias("message", "m2", "m3"); desk.live(deleted("m4")); }, {}],
    ["a second id makes no second row, and an edit of it reaches the first", (desk) => { desk.live(said("m1", "First")); desk.alias("message", "m1", "m2"); desk.live(said("m2", "First"), edited("m2", "Edited")); }, { messages: ["m1 in garden: Edited"] }],
    ["the bound of one id takes the messages under the other once the alias arrives", (desk) => { desk.live(said("m1", "First", { chat: "garden-hidden" }), emptied("ThreadCleared", "garden", { at: "10:05" })); desk.alias("thread", "garden", "garden-hidden"); }, {}],
  ]);

  test("an alias of a chat ends the claims of both ids and puts their questions in doubt", () => {
    const desk = startDesk();
    desk.asks("q", "garden-hidden");
    desk.alias("thread", "garden", "garden-hidden");
    expect(desk.ended()).toEqual(["garden and garden-hidden"]);
    expect(desk.answers("q", text("m1", "First"))).toEqual({ isInDoubt: true, rows: ["m1"] });
  });
});

describe("a change cannot be true", () => {
  const foreign = { platform: "invented", account: "account-2", id: "garden" };

  test("another account, a deletion without a chat and an unknown kind are left out with a gap each", () => {
    const strict = startDesk({ ...account, capabilities: { operations: [operation] } });
    strict.live(
      said("m1", "First"),
      decodeChange({ _tag: "ThreadUpdated", info: { thread: foreign, kind: "channel", name: "Foreign" } }),
      deleted("m1", { isChatNamed: false }),
      decodeChange({ _tag: "RowObserved", entity: "person", key: "ada", row: { name: "Ada" } }),
      decodeChange({ _tag: "RowRemoved", entity: "message", key: '["m1","garden"]' }),
      said("m2", "Second"),
    );
    expect({ messages: strict.messages(), threads: strict.things("thread"), people: strict.things("person"), gaps: strict.gaps() }).toEqual({ messages: [first, "m2 in garden: Second"], threads: [], people: [], gaps: ["anywhere thread", "anywhere message", "anywhere room", "anywhere room"] });
  });

  test("a batch without a checkpoint needs an occurrence for each removal of a row, a chat or a reaction", () => {
    const batch = (changes: ReadonlyArray<Change>, checkpoint?: { readonly scope: string; readonly epoch: string; readonly after: null; readonly value: string }) => ({ _tag: "Batch", source: "live", changes, ...(checkpoint === undefined ? {} : { checkpoint }) }) as const;
    for (const removal of [(when: Happened) => rowGone("r1", when), (when: Happened) => emptied("ThreadDeleted", "garden", when), (when: Happened) => unreacted("m1", "bo", "👍", when)]) {
      expect(lacksProof(batch([said("m1", "First"), removal({ at: "10:05" })]))).toBe(true);
      expect(lacksProof(batch([said("m1", "First"), removal({ at: "10:05", occurrence: "gone" })]))).toBe(false);
      expect(lacksProof(batch([said("m1", "First"), removal({ at: "10:05" })], { scope: "all", epoch: "one", after: null, value: "1" }))).toBe(false);
    }
    expect(lacksProof(batch([said("m1", "First"), deleted("m1"), emptied("ThreadCleared", "garden", { at: "10:05" })]))).toBe(false);
  });
});

describe("a gap", () => {
  test("of one chat has one entry for each kind, and one of the account has them all", () => {
    const desk = startDesk();
    desk.gap({ chat: "garden", kinds: ["MessageEdited", "ReactionAdded", "ThreadDeleted", "RowObserved"], range: { from: "5", to: "7" } });
    desk.gap({ kinds: ["ThreadDeleted", "PersonUpdated", "RowRemoved"] });
    expect(desk.lost().map(({ scope, kinds, start, end }) => ({ scope, kinds, start, end }))).toEqual([
      { scope: 'message{"thread":"garden"}', kinds: ["message"], start: "5", end: "7" },
      { scope: "room", kinds: ["room"], start: "5", end: "7" },
      { scope: "thread", kinds: ["thread"], start: "5", end: "7" },
      { scope: null, kinds: ["message", "person", "room", "thread"], start: null, end: null },
    ]);
  });

  test("of messages ends the claims of its chats, and one of people ends none", () => {
    const desk = startDesk();
    desk.alias("thread", "garden", "garden-hidden");
    desk.asks("one", "garden");
    desk.asks("two", "kitchen");
    desk.gap({ kinds: ["PersonUpdated"] });
    expect(desk.ended()).toEqual(["garden and garden-hidden"]);
    desk.gap({ chat: "garden-hidden", kinds: ["MessageCreated"] });
    expect({ ended: desk.ended().at(-1), one: desk.answers("one").isInDoubt }).toEqual({ ended: "garden-hidden and garden", one: true });
    desk.gap({ kinds: ["MessageCreated"] });
    expect({ ended: desk.ended().at(-1), two: desk.answers("two").isInDoubt }).toEqual({ ended: "every chat", two: true });
  });
});

describe("a change arrives twice", () => {
  test("a known one from live and history is left out, and a repair works it out again", () => {
    const desk = startDesk();
    const changes = [said("m1", "First"), edited("m1", "Two", { occurrence: "two" }), edited("m1", "Three", { occurrence: "three" })];
    desk.live(...changes);
    desk.live(changes[1] ?? said("m1", "First"));
    desk.history(changes[1] ?? said("m1", "First"));
    expect(desk.messages()).toEqual(["m1 in garden: Three"]);
    desk.repair(...changes.slice(0, 2));
    expect(desk.messages()).toEqual(["m1 in garden: Two"]);
    desk.repair(...changes.slice(2));
    expect({ messages: desk.messages(), events: desk.events() }).toEqual({ messages: ["m1 in garden: Three"], events: ["two", "three"] });
  });

  test("one that found nothing is remembered, and a repair commits it once the message is there", () => {
    const desk = startDesk();
    const edit = edited("m1", "Edited", { at: "10:05", occurrence: "edit" });
    desk.live(edit);
    desk.live(edit);
    expect({ left: desk.left(), events: desk.events() }).toEqual({ left: ["edit"], events: [] });
    desk.live(said("m1", "First"), edit);
    expect(desk.messages()).toEqual([first]);
    desk.repair(edit);
    expect({ messages: desk.messages(), left: desk.left(), events: desk.events() }).toEqual({ messages: ["m1 in garden: Edited"], left: [], events: ["edit"] });
  });

  test("one that writes several rows gives its occurrence to the last", () => {
    const desk = startDesk();
    desk.live(said("m1", "First"), said("m2", "First"));
    desk.alias("message", "m1", "m2");
    const { changes } = takeChange(account, savedOf({ entities: desk.table(), aliases: [{ kind: "message", id: "m1", group: "m1" }, { kind: "message", id: "m2", group: "m1" }] }), concealed("m1", "view_once", { occurrence: "gone" }), { source: "live", at: 9 });
    expect(changes.map(({ removed, occurrence }) => ({ removed, occurrence }))).toEqual([{ removed: true, occurrence: undefined }, { removed: false, occurrence: undefined }, { removed: true, occurrence: undefined }, { removed: false, occurrence: "gone" }]);
  });
});

describe("a second id of a message means two chats", () => {
  const changesIn = (chat: string): ReadonlyArray<readonly [string, Change, ReadonlyArray<string>]> => [
    ["an edit", edited("new", "Edited", { chat, at: "10:05" }), []],
    ["a reaction", reacted("new", "bo", "👍", { chat }), []],
    ["the removal of a reaction", unreacted("new", "bo", "👍", { chat }), []],
    ["a text that can be seen once", concealed("new", "view_once", { chat }), [`new in ${chat}: (view_once)`]],
    ["a text that expires", concealed("new", "expiring", { chat }), [`new in ${chat}: (expiring)`]],
    ["a deletion", deleted("new", { chat }), []],
  ];

  const before = [said("old", "First"), said("old", "Other", { chat: "kitchen" })];

  const messages = ["old in garden: First", "old in kitchen: Other"];

  for (const [name, change, added] of changesIn("garden")) {
    test(`${name} under it leaves the message beside it with a gap`, () => {
      const desk = startDesk();
      desk.live(...before);
      desk.alias("message", "old", "new");
      expect(desk.gaps()).toEqual([]);
      desk.live(change);
      expect({ messages: desk.messages(), gaps: desk.gaps() }).toEqual({ messages: [...messages, ...added], gaps: [inChat("garden")] });
    });

    test(`${name} before the alias leaves a gap once the alias arrives`, () => {
      const desk = startDesk();
      desk.live(...before, change);
      expect(desk.gaps()).toEqual([]);
      desk.alias("message", "old", "new");
      expect({ messages: desk.messages(), gaps: desk.gaps() }).toEqual({ messages: [...messages, ...added], gaps: [inChat("garden")] });
    });
  }

  test("an edit of a saved message leaves the older text beside it with a gap once the alias arrives", () => {
    const desk = startDesk();
    desk.live(...before, said("new", "First"), edited("new", "Edited"));
    desk.alias("message", "old", "new");
    expect({ messages: desk.messages(), gaps: desk.gaps() }).toEqual({ messages: [...messages, "new in garden: Edited"], gaps: [inChat("garden")] });
  });

  const [alias, first] = [["message", "old", "new"], said("new", "First", { chat: "kitchen" })] as const;

  const orders: ReadonlyArray<readonly [string, ReadonlyArray<Change>, ReadonlyArray<string>]> = [
    ["an edit", [edited("old", "Edited", { at: "10:05" }), said("new", "First")], ["new in garden: First"]],
    ["a reaction", [reacted("old", "bo", "👍"), said("new", "First")], ["new in garden: First"]],
    ["another text", [said("old", "Edited"), said("new", "First")], ["new in garden: First", "old in garden: Edited"]],
    ["a message without a key and an edit beside it", [concealed("old", "withheld"), said("new", "First"), edited("new", "Edited", { at: "10:05" }), said("old", "First")], ["new in garden: Edited", "old in garden: First"]],
  ];

  for (const [name, changes, messages] of orders) {
    test(`${name} before its message leaves the same gap with the alias first and last`, () => {
      const [early, late] = [startDesk(), startDesk()];
      early.live(first);
      early.alias(...alias);
      expect(early.gaps()).toEqual([]);
      early.live(...changes);
      late.live(first, ...changes);
      late.alias(...alias);
      const expected = { messages: [...messages, "new in kitchen: First"].toSorted(), gaps: [inChat("garden")] };
      expect({ messages: early.messages().toSorted(), gaps: [...new Set(early.gaps())] }).toEqual(expected);
      expect({ messages: late.messages().toSorted(), gaps: [...new Set(late.gaps())] }).toEqual(expected);
    });
  }

  test("a message that comes a second time leaves no second gap", () => {
    const desk = startDesk();
    desk.alias(...alias);
    desk.live(...before, said("new", "Edited"));
    expect(desk.gaps()).toEqual([inChat("garden")]);
    desk.live(said("new", "Edited"));
    expect(desk.gaps()).toEqual([inChat("garden")]);
  });

  test("two rows that differ in a reaction or a file alone leave a gap once the alias arrives", () => {
    for (const other of [[said("new", "First"), reacted("new", "bo", "👍")], [said("new", "First", { files: ["f1"] })]]) {
      const desk = startDesk();
      desk.live(...before, ...other);
      desk.alias(...alias);
      expect(desk.gaps()).toEqual([inChat("garden")]);
    }
  });

  test("a page that is read again leaves no gap, and brings the newer text behind it", () => {
    const desk = startDesk();
    desk.alias(...alias);
    desk.live(...before, said("new", "Edited"), said("m9", "Ninth"));
    expect(desk.gaps()).toEqual([inChat("garden")]);
    for (const words of ["Ninth", "Newest"]) {
      desk.asks("q");
      expect(desk.answers("q", text("new", "Edited"), text("m9", words))).toEqual({ isInDoubt: false, rows: ["new", "m9"] });
    }
    expect({ messages: desk.messages(), gaps: desk.gaps() }).toEqual({ messages: [...messages, "new in garden: Edited", "m9 in garden: Newest"], gaps: [inChat("garden")] });
  });

  for (const [name, saved, change] of [
    ["a late key", concealed("new", "withheld"), said("new", "Edited", { chat: "garden-hidden" })],
    ["a text that can be seen once", said("new", "First"), concealed("new", "view_once", { chat: "garden-hidden" })],
    ["the news that an unread text can be seen once", concealed("new", "withheld"), concealed("new", "view_once", { chat: "garden-hidden" })],
  ] as const) {
    test(`${name} under the second id of the chat leaves a gap with the alias first and last`, () => {
      for (const isFirst of [true, false]) {
        const desk = startDesk();
        desk.alias("thread", "garden", "garden-hidden");
        if (isFirst) desk.alias(...alias);
        desk.live(...before, saved);
        expect(desk.gaps()).toEqual([]);
        desk.live(change);
        if (!isFirst) desk.alias(...alias);
        expect(desk.gaps()).toHaveLength(1);
      }
    });
  }

  test("a late alias leaves no gap for a message without a key, or for the edit of another member", () => {
    for (const change of [concealed("new", "withheld"), edited("new", "Edited", { by: "bo" })]) {
      const desk = startDesk();
      desk.live(...before, change);
      desk.alias(...alias);
      expect(desk.gaps()).toEqual([]);
    }
  });

  test("a change leaves no gap without a message beside it, for another member, or for a repeated text", () => {
    const desk = startDesk();
    desk.live(...before);
    desk.alias("message", "old", "new");
    desk.live(...changesIn("attic").map(([, change]) => change), edited("new", "Edited", { by: "bo" }), said("new", "First"));
    expect(desk.gaps()).toEqual([]);
  });
});

describe("a tool asks for messages", () => {
  test("it gets no message that is deleted here and no text that can be seen once here", () => {
    const desk = startDesk();
    desk.live(deleted("gone"), concealed("once", "view_once"), concealed("soon", "expiring", { by: "ada" }), deleted("doubtful", { by: "bo" }), emptied("ThreadCleared", "kitchen", { at: "10:05" }));
    desk.asks("q");
    const page = [text("gone", "One"), text("once", "Two"), text("soon", "Three"), text("doubtful", "Four", { by: null }), text("old", "Five", { chat: "kitchen" }), hidden("new", "expiring"), hidden("once", "view_once"), text("fine", "Six")];
    expect(desk.answers("q", ...page).rows).toEqual(["new", "once", "fine"]);
    expect(page.map(desk.shows)).toEqual([false, false, false, false, false, true, true, true]);
  });
});

describe("an order that once went wrong", () => {
  plays([
    ["a chat is emptied, a later message follows, and a repair brings both", (desk) => desk.repair(said("m1", "First"), emptied("ThreadCleared", "garden", { at: "10:05" }), said("m3", "Third", { sent: "10:10" })), { messages: ["m3 in garden: Third"] }],
    ["the emptying of a chat is repeated behind a later message", (desk) => { const clear = emptied("ThreadCleared", "garden", { at: "10:05" }); desk.live(said("m1", "First"), clear, said("m3", "Third", { sent: "10:10" })); desk.live(clear); }, { messages: ["m3 in garden: Third"] }],
    ["an emptied chat with an occurrence takes each of its messages", (desk) => desk.live(said("m1", "First"), said("m3", "Third", { sent: "10:10" }), emptied("ThreadCleared", "garden", { last: "10:10", occurrence: "clear" })), {}],
    ["a deletion without a chat overtakes the page that brings the message", (desk) => { desk.asks("q"); desk.live(deleted("m1", { isChatNamed: false })); expect(desk.answers("q", text("m1", "First")).rows).toEqual([]); }, {}],
    ["a deletion without a chat follows the page that brought the message", (desk) => { desk.asks("q"); desk.answers("q", text("m1", "First")); desk.live(deleted("m1", { isChatNamed: false })); }, {}],
    ["an edit is lost, and a page asked for after the gap brings its text", (desk) => { desk.live(said("m1", "First")); desk.gap({ chat: "garden", kinds: ["MessageEdited"] }); desk.asks("q"); expect(desk.answers("q", text("m1", "Edited")).isInDoubt).toBe(false); }, { messages: ["m1 in garden: Edited"], gaps: [inChat("garden")] }],
    ["a message in a claimed range loses its text", (desk) => { desk.live(said("m1", "First")); desk.asks("q"); desk.answers("q", text("m1", "First"), text("m3", "Third", { sent: "10:10" })); expect(desk.ended()).toEqual([]); desk.live(concealed("m1", "view_once", { by: "ada" })); expect(new Set(desk.ended())).toEqual(new Set(["garden at 10:00"])); }, { messages: ["m1 in garden: (view_once)", "m3 in garden: Third"] }],
    ["the alias comes before the message, and the deletion names the other id", (desk) => { desk.alias("message", "m1", "m2"); desk.live(said("m1", "First"), deleted("m2")); }, {}],
    ["a message stands under two ids of its chat, and a deletion without a chat takes both", (desk) => { desk.live(said("m1", "First")); desk.history(said("m1", "First", { chat: "garden-hidden" })); desk.alias("thread", "garden", "garden-hidden"); desk.live(deleted("m1", { isChatNamed: false })); }, {}],
    ["two changes that nobody can apply leave a gap for each kind", (desk) => desk.live(said("m1", "First"), said("m1", "Other", { chat: "kitchen" }), deleted("m1", { isChatNamed: false, occurrence: "gone" }), decodeChange({ _tag: "RowObserved", entity: "nothing", key: "r9", row: 3 })), { messages: [first, "m1 in kitchen: Other"], gaps: ["anywhere message", "anywhere room"] }],
    ["the people of a proven chat end no claim and stand in a scope of their own", (desk) => { desk.asks("q"); desk.answers("q", text("m1", "First")); desk.live(person("ada", "Ada")); expect({ ended: desk.ended(), scopes: desk.table().map(({ scope }) => scope) }).toEqual({ ended: [], scopes: ['message{"thread":"garden"}', "person"] }); }, { messages: [first] }],
    ["a message without an occurrence is repeated under a known edit", (desk) => { const changes = [said("m1", "First"), edited("m1", "Edited", { occurrence: "edit" })]; desk.live(...changes); desk.repair(...changes); }, { messages: ["m1 in garden: Edited"] }],
    ["a known deletion of a chat is repeated behind an update without an occurrence", (desk) => { const changes = [chat("garden", "Garden"), emptied("ThreadDeleted", "garden", { at: "10:05", occurrence: "gone" })]; desk.live(...changes); desk.repair(...changes); }, { gaps: ["thread thread"] }],
    ["a message without a key is edited, then the page brings the older text", (desk) => { desk.live(concealed("m1", "withheld", { by: "ada" })); desk.asks("q"); desk.live(edited("m1", "Edited", { at: "10:05" })); expect(desk.answers("q", text("m1", "First")).isInDoubt).toBe(true); }, { messages: [first], gaps: [inChat("garden")] }],
    ["a text is fetched, and it can be seen once by the time it is shown", (desk) => { desk.live(said("m1", "First")); desk.live(concealed("m1", "view_once", { by: "ada" })); expect(desk.shows(text("m1", "First"))).toBe(false); }, { messages: ["m1 in garden: (view_once)"] }],
    ["a text that can be seen once stands under the other id until the alias", (desk) => { desk.live(said("m1", "First")); desk.history(said("m2", "First")); desk.live(concealed("m2", "view_once", { by: "ada" })); desk.alias("message", "m1", "m2"); expect(desk.holds("First")).toBe(false); }, { messages: ["m1 in garden: (view_once)", "m2 in garden: (view_once)"] }],
    ["the name of a deleted chat stands under its other id until the alias", (desk) => { desk.live(chat("garden", "Garden", { at: "10:00" }), chat("garden-hidden", "Garden", { at: "10:01" }), emptied("ThreadDeleted", "garden", { at: "10:05" })); desk.alias("thread", "garden", "garden-hidden"); expect(desk.holds("Garden")).toBe(false); }, { gaps: ["thread thread"] }],
    ["a known deletion of a chat is repeated behind an older update", (desk) => { const [update, gone] = [chat("garden", "Garden", { at: "10:00", occurrence: "named" }), emptied("ThreadDeleted", "garden", { at: "10:05", occurrence: "gone" })]; desk.live(gone); desk.repair(update); expect(desk.things("thread")).toEqual([]); desk.repair(gone); }, {}],
    ["a known removal of a row is repeated behind an older update", (desk) => { const [update, gone] = [row("r1", "Greenhouse", { at: "10:00", occurrence: "seen" }), rowGone("r1", { at: "10:05", occurrence: "gone" })]; desk.live(gone); desk.repair(update); expect(desk.things("room")).toEqual([]); desk.repair(gone); }, {}],
    ["the last of two edits without times comes live, then a repair brings both", (desk) => { const [one, two] = [edited("m1", "One", { occurrence: "one" }), edited("m1", "Two", { occurrence: "two" })]; desk.live(said("m1", "First"), two); desk.repair(one, two); }, { messages: ["m1 in garden: Two"] }],
    ["an older update of a chat comes behind its deletion", (desk) => desk.live(emptied("ThreadDeleted", "garden", { at: "10:05" }), chat("garden", "Garden", { at: "10:00" })), {}],
    ["a known row is reported again behind its removal", (desk) => { const seen = row("r1", "Greenhouse", { occurrence: "seen" }); desk.live(seen, rowGone("r1"), seen, seen); }, {}],
    ["a repeated message does not bring back the file that an edit took", (desk) => { const changes = [said("m1", "First", { files: ["f1"] }), edited("m1", "Two", { at: "10:05", files: ["f2"] }), edited("m1", "Three", { at: "10:06" })]; desk.live(...changes); desk.repair(...changes); }, { messages: ["m1 in garden: Three, file f2"] }],
    ["an edit under the other id of the chat, the alias, then the page with the older text", (desk) => { desk.live(said("m1", "First")); desk.asks("q"); desk.live(edited("m1", "Edited", { chat: "garden-hidden", at: "10:05" })); desk.alias("thread", "garden", "garden-hidden"); expect(desk.answers("q", text("m1", "Older")).isInDoubt).toBe(true); }, { messages: [first], gaps: [inChat("garden")] }],
    ["a page has a row of another chat, which was edited since", (desk) => { desk.live(said("m1", "First", { chat: "garden-hidden" })); desk.asks("q"); desk.live(edited("m1", "Edited", { chat: "garden-hidden", at: "10:05" })); expect(desk.answers("q", text("m1", "First", { chat: "garden-hidden" })).isInDoubt).toBe(true); }, { messages: ["m1 in garden-hidden: Edited"] }],
    ["a chat returns after its deletion, and its known alias comes again", (desk) => { desk.live(chat("garden", "Garden", { at: "10:00" }), chat("garden-hidden", "Garden", { at: "10:01" })); desk.alias("thread", "garden", "garden-hidden"); desk.live(emptied("ThreadDeleted", "garden", { at: "10:05" }), chat("garden", "Garden again", { at: "10:10" })); desk.alias("thread", "garden", "garden-hidden"); }, { threads: ["garden: Garden again"] }],
    ["a text that can be seen once arrives without an author", (desk) => { desk.live(said("m1", "First"), concealed("m1", "view_once")); expect(desk.holds("First")).toBe(false); }, { messages: ["m1 in garden: (view_once)"] }],
    ["a reaction to an unknown message, then a page brings the message", (desk) => { desk.live(reacted("m1", "bo", "👍", { occurrence: "liked" })); desk.asks("q"); desk.answers("q", text("m1", "First")); }, { messages: [first], gaps: [inChat("garden")] }],
    ["two open questions, and the late page of the first one has the older text", (desk) => { desk.asks("one"); desk.gap({ chat: "garden", kinds: ["MessageEdited"] }); desk.asks("two"); expect(desk.answers("two", text("m1", "Edited")).isInDoubt).toBe(false); expect(desk.answers("one", text("m1", "First")).isInDoubt).toBe(true); }, { messages: ["m1 in garden: Edited"], gaps: [inChat("garden")] }],
    ["a reaction under one id of a person is taken back under the other", (desk) => { desk.live(said("m1", "First"), reacted("m1", "ada", "👍", { occurrence: "liked" })); desk.alias("person", "ada", "ada-hidden"); desk.live(unreacted("m1", "ada-hidden", "👍", { occurrence: "taken back" })); }, { messages: [first] }],
    ["a readable row and one without a key join, and the first text arrives after the edit", (desk) => { desk.live(concealed("m1", "withheld", { by: "ada" })); desk.history(said("m1", "First", { chat: "garden-hidden" })); desk.live(edited("m1", "Edited", { chat: "garden-hidden", at: "10:05" })); desk.alias("thread", "garden", "garden-hidden"); desk.live(said("m1", "First")); }, { messages: ["m1 in garden: (withheld)", "m1 in garden-hidden: Edited"] }],
    ["a page brings the text of two joined rows, and both have the reaction of one", (desk) => { desk.live(concealed("m1", "withheld", { by: "ada" })); desk.history(said("m1", "First", { chat: "garden-hidden" })); desk.live(reacted("m1", "bo", "👍", { chat: "garden-hidden" })); desk.alias("thread", "garden", "garden-hidden"); desk.live(said("m1", "First")); desk.asks("q"); desk.answers("q", text("m1", "First")); }, { messages: [`${first}, 👍 bo`, "m1 in garden-hidden: First, 👍 bo"] }],
    ["the deletion of a chat stops after its first write, the chat comes back, and the deletion arrives again", (desk) => { const gone = emptied("ThreadDeleted", "garden", { last: "10:10", occurrence: "gone" }); desk.live(chat("garden", "Garden"), said("m1", "First"), said("m3", "Third", { sent: "10:10" })); desk.endsAfterItsFirstWrite(gone); expect(desk.messages()).toHaveLength(2); desk.starts(); expect(desk.messages()).toEqual([]); desk.live(chat("garden", "Garden again"), gone); }, { threads: ["garden: Garden again"] }],
    ["a second removal without a time keeps the first one's time", (desk) => desk.live(rowGone("r1", { at: "10:05", occurrence: "one" }), rowGone("r1", { occurrence: "two" }), row("r1", "Greenhouse", { at: "10:00", occurrence: "seen" })), {}],
  ]);
});

describe("the alias of a person comes last", () => {
  const words = ["message", "edit", "deletion", "add", "remove one", "remove all"] as const;

  type Step = readonly [(typeof words)[number], "phone" | "hidden"];

  const changeOf = ([word, by]: Step, place: number): Change => {
    const when = { at: `10:0${place}`, occurrence: `event ${place}` };
    switch (word) {
      case "message":
        return said("m1", "First", { by });
      case "edit":
        return edited("m1", `Edit ${place}`, { by, ...when });
      case "deletion":
        return deleted("m1", { by, ...when });
      case "add":
        return reacted("m1", by, "👍", when);
      case "remove one":
        return unreacted("m1", by, "👍", when);
      case "remove all":
        return unreacted("m1", by, undefined, when);
    }
  };

  const people = ["phone", "hidden"] as const;

  const steps = words.flatMap((word) => people.map((by): Step => [word, by]));

  const changes = [1, 2, 3, 4].map((place) => steps.map((step) => ({ step, change: changeOf(step, place) })));

  const joined = alias("person", "phone", "hidden");

  const nothing = savedOf({});

  const textsIn = ({ messages }: Saved) => [...messages.values()].flatMap(({ body }) => (body === null ? [] : [body.contentState === "normal" ? body.text : body.contentState]));

  const reactionsIn = ({ messages }: Saved) => [...messages.values()].flatMap(({ body }) => (body === null ? [] : [new Set(body.reactions.map(({ emoji }) => emoji)).size]));

  test("a message ends as with the alias first, or a gap says so, in all 11510 orders", () => {
    let orders = 0;
    const surprises: Array<string> = [];
    const walk = (before: ReadonlyArray<Step>, early: Saved, late: Saved, hasGap: boolean) => {
      if (before.some(([word]) => word === "message")) {
        const { saved: end, gaps } = takeAlias(late, joined, 9);
        orders += 1;
        if (!hasGap && gaps.length === 0) {
          const added = before.filter(([word]) => word === "add").map(([, by]) => by);
          const taken = before.filter(([word]) => word.startsWith("remove")).map(([, by]) => by);
          const isTakenByOther = added.some((by) => taken.some((other) => other !== by));
          if (!Bun.deepEquals(textsIn(early), textsIn(end)) || (!isTakenByOther && !Bun.deepEquals(reactionsIn(early), reactionsIn(end)))) surprises.push(before.map((step) => step.join(" ")).join(", "));
        }
      }
      for (const { step, change } of changes[before.length] ?? []) {
        const arrival = { source: "live", at: before.length + 1 } as const;
        const taken = takeChange(account, late, change, arrival);
        walk([...before, step], takeChange(account, early, change, arrival).saved, taken.saved, hasGap || taken.gaps.length > 0);
      }
    };
    walk([], takeAlias(nothing, joined, 0).saved, nothing, false);
    expect({ orders, surprises }).toEqual({ orders: 11_510, surprises: [] });
  });
});
