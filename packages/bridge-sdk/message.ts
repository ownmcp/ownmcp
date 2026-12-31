import { Schema } from "effect";
import { ChatMessage } from "effect/chat";
import { MessageId, PersonId, ThreadAddress } from "./identity.ts";
import { Attachment } from "./media.ts";

export const Mention = ChatMessage.Mention;

export type Mention = ChatMessage.Mention;

export const ReplyTo = ChatMessage.ReplyTo;

export type ReplyTo = ChatMessage.ReplyTo;

export const Author = Schema.Struct({
  id: Schema.NullOr(PersonId),
  name: Schema.optionalKey(Schema.String),
  isBot: Schema.optionalKey(Schema.Boolean),
  isSelf: Schema.NullOr(Schema.Boolean),
}).annotate({ identifier: "Author" });

export type Author = typeof Author.Type;

const isHigh = (unit: number) => unit >= 0xd800 && unit <= 0xdbff;

const isLow = (unit: number) => unit >= 0xdc00 && unit <= 0xdfff;

const splitsCharacter = (text: string, at: number) => isHigh(text.charCodeAt(at - 1)) && isLow(text.charCodeAt(at));

const isWhole = (text: string, { start, end }: Mention) => Number.isInteger(start) && Number.isInteger(end) && start >= 0 && start < end && end <= text.length && !splitsCharacter(text, start) && !splitsCharacter(text, end);

export const validMentions = (text: string, mentions: ReadonlyArray<Mention>): ReadonlyArray<Mention> => {
  const whole = mentions.filter((mention) => isWhole(text, mention));
  const ordered = whole.toSorted((a, b) => a.start - b.start);
  const apart = new Set<Mention>();
  let reached = 0;
  for (const [at, mention] of ordered.entries()) {
    if (reached <= mention.start && mention.end <= (ordered[at + 1]?.start ?? text.length)) apart.add(mention);
    reached = Math.max(reached, mention.end);
  }
  return whole.filter((mention) => apart.has(mention));
};

const shown = { id: MessageId, thread: ThreadAddress, timestamp: Schema.DateTimeUtcFromString };

const hidden = { ...shown, authorId: Schema.optionalKey(PersonId) };

const hasValidMentions = Schema.makeFilter(({ text, mentions }: { readonly text: string; readonly mentions: ReadonlyArray<Mention> }) => validMentions(text, mentions).length === mentions.length, {
  expected: "mentions that are whole, apart from each other and inside the text",
});

export const EditedContent = Schema.Struct({ text: Schema.String, mentions: Schema.Array(Mention), attachments: Schema.optionalKey(Schema.Array(Attachment)) })
  .check(hasValidMentions)
  .annotate({ identifier: "EditedContent" });

export type EditedContent = typeof EditedContent.Type;

export const Message = Schema.Union([
  Schema.Struct({
    ...shown,
    contentState: Schema.Literal("normal"),
    author: Author,
    text: Schema.String,
    mentions: Schema.Array(Mention),
    replyTo: Schema.optionalKey(ReplyTo),
    attachments: Schema.Array(Attachment),
  }).check(hasValidMentions),
  Schema.Struct({ ...hidden, contentState: Schema.Literal("expiring"), expiresAt: Schema.optionalKey(Schema.DateTimeUtcFromString) }),
  Schema.Struct({ ...hidden, contentState: Schema.Literals(["view_once", "withheld"]) }),
]).annotate({ identifier: "Message" });

export type Message = typeof Message.Type;

export type ContentState = Message["contentState"];
