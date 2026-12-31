import { DateTime, Schema } from "effect";
import { ChatEvent } from "effect/chat";

const Id = Schema.NonEmptyString;

export const ThreadId = Id.pipe(Schema.brand("ThreadId"));

export type ThreadId = typeof ThreadId.Type;

export const PersonId = Id.pipe(Schema.brand("PersonId"));

export type PersonId = typeof PersonId.Type;

export const MessageId = Id.pipe(Schema.brand("MessageId"));

export type MessageId = typeof MessageId.Type;

export const OccurrenceId = Id.pipe(Schema.brand("OccurrenceId"));

export type OccurrenceId = typeof OccurrenceId.Type;

export const RouteId = Id.pipe(Schema.brand("RouteId"));

export type RouteId = typeof RouteId.Type;

export const Position = Id.pipe(Schema.brand("Position"));

export type Position = typeof Position.Type;

export const Binding = Schema.Struct({ account: Id, route: RouteId, generation: Schema.Int.check(Schema.isGreaterThan(0)) }).annotate({ identifier: "Binding" });

export type Binding = typeof Binding.Type;

export const ThreadAddress = Schema.Struct({ platform: Id, account: Id, id: ThreadId }).annotate({ identifier: "ThreadAddress" });

export type ThreadAddress = typeof ThreadAddress.Type;

export const ThreadKind = ChatEvent.ThreadKind;

export type ThreadKind = ChatEvent.ThreadKind;

export const ThreadParent = Schema.Struct({ kind: Schema.Literals(["space", "thread"]), id: ThreadId }).annotate({ identifier: "ThreadParent" });

export type ThreadParent = typeof ThreadParent.Type;

export const Person = Schema.Struct({
  id: PersonId,
  name: Schema.optionalKey(Schema.String),
  handle: Schema.optionalKey(Schema.String),
  isBot: Schema.optionalKey(Schema.Boolean),
  isSelf: Schema.NullOr(Schema.Boolean),
}).annotate({ identifier: "Person" });

export type Person = typeof Person.Type;

export const Alias = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("thread"), from: ThreadId, to: ThreadId, evidence: Schema.Literals(["event", "lookup", "session"]) }),
  Schema.Struct({ kind: Schema.Literal("person"), from: PersonId, to: PersonId, evidence: Schema.Literals(["event", "lookup", "session"]) }),
  Schema.Struct({ kind: Schema.Literal("message"), from: MessageId, to: MessageId, evidence: Schema.Literals(["event", "lookup", "session"]) }),
]).annotate({ identifier: "Alias" });

export type Alias = typeof Alias.Type;

export const Coverage = Schema.Struct({
  from: Position,
  to: Position,
  since: Schema.optionalKey(Schema.DateTimeUtcFromString),
  until: Schema.optionalKey(Schema.DateTimeUtcFromString),
  covered: Schema.Array(Schema.String),
})
  .check(Schema.makeFilter(({ since, until }) => (since === undefined) === (until === undefined), { expected: "since and until together, or neither of them" }))
  .check(Schema.makeFilter(({ since, until }) => since === undefined || until === undefined || DateTime.isLessThanOrEqualTo(since, until), { expected: "a since that is not after until" }))
  .annotate({ identifier: "Coverage" });

export type Coverage = typeof Coverage.Type;

export const ProvenIdentity = Schema.Struct({
  authority: Id,
  subject: Id,
  displayName: Schema.optionalKey(Schema.String),
}).annotate({ identifier: "ProvenIdentity" });

export type ProvenIdentity = typeof ProvenIdentity.Type;
