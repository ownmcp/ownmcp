import { Record, Schema } from "effect";

export const coreVersion = "core@1";

const Id = Schema.NonEmptyString;
const Instant = Schema.DateTimeUtcFromString;
const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

export const Person = Schema.Struct({
  id: Id,
  name: Schema.String,
  handle: Schema.optionalKey(Schema.String),
  profileUrl: Schema.optionalKey(Schema.String),
}).annotate({ identifier: "Person" });

export const Attachment = Schema.Struct({
  id: Id,
  mediaType: Schema.String,
  name: Schema.optionalKey(Schema.String),
  byteSize: Schema.optionalKey(Count),
  url: Schema.optionalKey(Schema.String),
}).annotate({ identifier: "Attachment" });

export const Conversation = Schema.Struct({
  id: Id,
  participantIds: Schema.Array(Id),
  title: Schema.optionalKey(Schema.String),
  updatedAt: Schema.optionalKey(Instant),
}).annotate({ identifier: "Conversation" });

const withheldContent = { id: Id, sentAt: Instant };

export const Message = Schema.Union([
  Schema.Struct({
    ...withheldContent,
    contentState: Schema.Literal("normal"),
    text: Schema.String,
    conversationId: Schema.optionalKey(Id),
    senderId: Schema.optionalKey(Id),
    attachments: Schema.optionalKey(Schema.Array(Attachment)),
  }),
  Schema.Struct({ ...withheldContent, contentState: Schema.Literal("expiring"), expiresAt: Schema.optionalKey(Instant) }),
  Schema.Struct({ ...withheldContent, contentState: Schema.Literals(["view_once", "withheld"]) }),
]).annotate({ identifier: "Message" });

export const Post = Schema.Struct({
  id: Id,
  text: Schema.String,
  publishedAt: Instant,
  authorId: Schema.optionalKey(Id),
  url: Schema.optionalKey(Schema.String),
  attachments: Schema.optionalKey(Schema.Array(Attachment)),
}).annotate({ identifier: "Post" });

export const core = { Person, Conversation, Message, Attachment, Post } as const;

export type CoreType = keyof typeof core;

export const coreTypes = Record.keys(core);

export const CoreType = Schema.Literals(coreTypes);

export const coreFields: { readonly [T in CoreType]: ReadonlyArray<string> } = {
  Person: ["id", "name"],
  Conversation: ["id", "participantIds"],
  Message: ["id", "sentAt", "text"],
  Attachment: ["id", "mediaType"],
  Post: ["id", "publishedAt", "text"],
};

export const resemblingCoreTypes = (names: Iterable<string>): ReadonlyArray<CoreType> => {
  const present = new Set(names);
  return coreTypes.filter((type) => coreFields[type].every((name) => present.has(name)));
};
