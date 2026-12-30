import { Schema } from "effect";

export const FileId = Schema.String.check(Schema.isPattern(/^[0-9a-z]{20}$/u)).annotate({ identifier: "FileId" });

export const Sha256 = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/u)).annotate({ identifier: "Sha256" });

const described = {
  id: FileId,
  name: Schema.String,
  type: Schema.String,
  size: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER })),
};

export const FileReference = Schema.Union([Schema.Struct({ ...described, state: Schema.Literal("incomplete") }), Schema.Struct({ ...described, state: Schema.Literal("ready"), sha256: Sha256 })]);

export type FileReference = typeof FileReference.Type;
