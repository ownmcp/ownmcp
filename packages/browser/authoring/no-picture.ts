import { Schema } from "effect";

export class NoPicture extends Schema.TaggedError<NoPicture>()("NoPicture", {
  reason: Schema.Literals(["backdrop", "comparison", "failed", "filter", "initial-letter", "place", "reflection", "shadow", "size", "stroke", "transition", "unplaced", "use"]),
}) {}

export const failed = new NoPicture({ reason: "failed" });
