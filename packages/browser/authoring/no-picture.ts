import { Schema } from "effect";

export class NoPicture extends Schema.TaggedError<NoPicture>()("NoPicture", {
  reason: Schema.Literals(["backdrop", "comparison", "failed", "filter", "reflection", "shadow", "stroke", "unplaced", "use"]),
}) {}

export const failed = new NoPicture({ reason: "failed" });
