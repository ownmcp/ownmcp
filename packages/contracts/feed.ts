import { Schema } from "effect";
import { orUnlisted } from "./unlisted.ts";

export const Position = Schema.String;

export const Sequence = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

export const LogGeneration = Schema.Int.check(Schema.isGreaterThan(0));

export const Gap = Schema.Struct({
  after: Position,
  resumeAfterGap: Schema.optionalKey(Position),
  sourceExtent: Schema.Union([orUnlisted(Schema.Literal("unknown")), Schema.Struct({ through: Position })]),
});

export type Gap = typeof Gap.Type;

const entityWith = <const Head extends Schema.Struct.Fields>(head: Head) => {
  const named = { ...head, kind: Schema.String, id: Schema.String };
  return Schema.Union([
    Schema.Struct({ ...named, removed: Schema.Boolean, skipped: orUnlisted(Schema.Literal("ResultTooLarge")) }),
    Schema.Struct({ ...named, removed: Schema.Literal(false), body: Schema.String }),
    Schema.Struct({ ...named, removed: Schema.Literal(true) }),
  ]);
};

const at = { position: Position, sequence: Sequence, logGeneration: LogGeneration };

export const FeedEvent = entityWith({ _tag: Schema.Literal("event"), ...at, projection: orUnlisted(Schema.Literals(["applied", "kept"])) });

export type FeedEvent = typeof FeedEvent.Type;

export const FeedUpdated = entityWith({ _tag: Schema.Literal("updated"), ...at });

export type FeedUpdated = typeof FeedUpdated.Type;

export const FeedChange = Schema.Union([FeedEvent, FeedUpdated]);

export type FeedChange = typeof FeedChange.Type;

export const FeedHead = Schema.Struct({ _tag: Schema.Literal("head"), head: Position, retained: Position, logGeneration: LogGeneration, delivered: Schema.NullOr(Position) });

export type FeedHead = typeof FeedHead.Type;

export const FeedGap = Schema.Struct({ _tag: Schema.Literal("gap"), logGeneration: LogGeneration, gap: Gap });

export type FeedGap = typeof FeedGap.Type;

export const FeedReset = Schema.Struct({ _tag: Schema.Literal("reset"), logGeneration: LogGeneration });

export type FeedReset = typeof FeedReset.Type;

const NotSearched = Schema.Array(Schema.String);

export const FeedEntity = entityWith({ sequence: Sequence });

export type FeedEntity = typeof FeedEntity.Type;

export const FeedSnapshot = Schema.Struct({ ...at, entities: Schema.Array(FeedEntity), notSearched: NotSearched, continuation: Schema.NullOr(Schema.String) });

export type FeedSnapshot = typeof FeedSnapshot.Type;

export const FeedRead = Schema.Struct({ items: Schema.Array(FeedChange), ...at, notSearched: NotSearched, gap: Schema.optionalKey(Gap) });

export type FeedRead = typeof FeedRead.Type;
