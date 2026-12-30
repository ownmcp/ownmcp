import { Schema } from "effect";

export class NoPicture extends Schema.TaggedError<NoPicture>()("NoPicture", {
  reason: Schema.Literals(["backdrop", "comparison", "failed", "filter", "initial-letter", "name", "place", "reflection", "shadow", "size", "stroke", "unplaced", "use"]),
}) {}

export const failed = new NoPicture({ reason: "failed" });
