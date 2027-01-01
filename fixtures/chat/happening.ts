import { Schema } from "effect";

const Id = Schema.NonEmptyString;

const isInstant = (text: string) => /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u.test(text) && !Number.isNaN(Date.parse(text));

const At = Schema.String.check(Schema.makeFilter(isInstant, { expected: "an instant in UTC, such as 2026-12-01T10:00:00.000Z" }));

const learned = Schema.Literals(["event", "lookup", "session"]);

export const Mark = Schema.Struct({ who: Id, start: Schema.Int, end: Schema.Int });

export type Mark = typeof Mark.Type;

export const Sent = Schema.Struct({
  chat: Id,
  id: Id,
  at: At,
  from: Schema.optionalKey(Id),
  name: Schema.optionalKey(Schema.String),
  mine: Schema.optionalKey(Schema.Boolean),
  text: Schema.optionalKey(Schema.String),
  marks: Schema.optionalKey(Schema.Array(Mark)),
  answers: Schema.optionalKey(Id),
  files: Schema.optionalKey(Schema.Array(Schema.Struct({ id: Id, name: Schema.optionalKey(Schema.String), contentType: Schema.optionalKey(Schema.String), size: Schema.optionalKey(Schema.Int) }))),
  hides: Schema.optionalKey(Schema.Literals(["key", "once", "pin", "timer"])),
  until: Schema.optionalKey(At),
});

export type Sent = typeof Sent.Type;

const repeatable = { event: Schema.optionalKey(Id), place: Schema.optionalKey(Id) };

export const Happening = Schema.TaggedUnion({
  CodeShown: { scan: Schema.optionalKey(Id), type: Schema.optionalKey(Id), until: Schema.optionalKey(At) },
  SecretAsked: { secret: Id, accepts: Schema.String, unlocks: Schema.optionalKey(Schema.Literal(true)) },
  SignedIn: { space: Id, who: Id, name: Schema.optionalKey(Schema.String), token: Id },
  SignInRefused: { why: Id },
  MessageSent: { ...repeatable, message: Sent },
  MessageChanged: { ...repeatable, chat: Id, id: Id, at: At, text: Schema.String, marks: Schema.optionalKey(Schema.Array(Mark)) },
  MessageGone: { ...repeatable, chat: Schema.optionalKey(Id), id: Id, at: Schema.optionalKey(At) },
  Reacted: { ...repeatable, chat: Id, id: Id, who: Id, sign: Schema.NullOr(Id), at: Schema.optionalKey(At) },
  ChatSeen: { ...repeatable, chat: Id, kind: Schema.Literals(["channel", "thread", "direct"]), name: Schema.optionalKey(Schema.String), topic: Schema.optionalKey(Schema.String), under: Schema.optionalKey(Schema.Struct({ kind: Schema.Literals(["space", "thread"]), id: Id })), readOnly: Schema.optionalKey(Schema.Literal(true)) },
  ChatEmptied: { ...repeatable, chat: Id, at: Schema.optionalKey(At), upTo: Schema.optionalKey(At), keepsStarred: Schema.optionalKey(Schema.Literal(true)) },
  ChatGone: { ...repeatable, chat: Id, at: Schema.optionalKey(At), upTo: Schema.optionalKey(At) },
  PersonSeen: { ...repeatable, who: Id, name: Schema.optionalKey(Schema.String), handle: Schema.optionalKey(Schema.String), mine: Schema.optionalKey(Schema.Boolean) },
  RowSeen: { ...repeatable, kind: Id, key: Id, fields: Schema.Record(Schema.String, Schema.Json) },
  RowGone: { ...repeatable, kind: Id, key: Id },
  SameAs: { kind: Schema.Literals(["person", "thread", "message"]), old: Id, now: Id, learned },
  Receipt: { chat: Id, id: Id, who: Schema.optionalKey(Id), state: Schema.Literals(["accepted", "refused", "delivered", "read"]), at: Schema.optionalKey(At), andBefore: Schema.optionalKey(Schema.Literal(true)) },
  HistoryPushed: { request: Schema.optionalKey(Id), messages: Schema.Array(Sent) },
  HistoryEnded: { request: Schema.optionalKey(Id), more: Schema.Literals(["yes", "no", "unknown"]) },
  HistoryHeld: { chat: Id, messages: Schema.Array(Sent), later: Schema.optionalKey(Schema.Literal(true)), starts: Schema.optionalKey(Id) },
  EventsMissed: { chat: Schema.optionalKey(Id), from: Schema.optionalKey(Id), to: Schema.optionalKey(Id) },
  Renumbered: { numbering: Id },
  AddressNamed: { host: Id },
  ConnectionLost: {},
  ConnectionSilent: {},
  ConnectionBack: {},
  SessionEnded: { why: Schema.Literals(["replaced", "signed_out", "locked", "outdated"]) },
  Paused: { until: Schema.optionalKey(At) },
  TokenEnds: { next: Id, answer: Schema.Literals(["given", "late", "lost", "held", "kept"]), unsaid: Schema.optionalKey(Schema.Literal(true)) },
  RenewalAnswered: {},
  NextWrite: { ends: Schema.Literals(["accepted", "refused", "paused", "lost", "unavailable", "cut", "held"]), id: Schema.optionalKey(Id), at: Schema.optionalKey(At), reference: Schema.optionalKey(Id), hides: Schema.optionalKey(Schema.Literal("timer")), until: Schema.optionalKey(At) },
  NextLookup: { ends: Schema.Literals(["lost", "unavailable", "cut"]) },
  FileHeld: { id: Id, host: Id, outside: Schema.optionalKey(Schema.Literal(true)), content: Schema.String, version: Schema.optionalKey(Id), sends: Schema.optionalKey(Schema.Int), unstated: Schema.optionalKey(Schema.Literal(true)), stalls: Schema.optionalKey(Schema.Literal(true)) },
  AnswerHeld: { operation: Id, answer: Schema.Json },
}).annotate({ identifier: "Happening" });

export type Happening = typeof Happening.Type;

type Ending = Extract<Happening, { readonly _tag: "NextWrite" }>["ends"];

const taking: ReadonlyArray<Ending> = ["accepted", "lost", "cut", "held"];

export const isTaking = (ends: Ending) => taking.includes(ends);
