import { Schema } from "effect";

export class NoPicture extends Schema.TaggedError<NoPicture>()("NoPicture", {
  reason: Schema.Literals(["backdrop", "comparison", "failed", "filter", "initial-letter", "reflection", "shadow", "stroke", "unplaced", "use"]),
}) {}

export const failed = new NoPicture({ reason: "failed" });
