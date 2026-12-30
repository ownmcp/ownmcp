import { Schema } from "effect";
import { Unconfirmed } from "./grant.ts";

export const DataClass = Schema.Literals(["browser", "mirror", "capture"]);

export type DataClass = typeof DataClass.Type;

export const DataDeletionRequest = Schema.Struct({ account: Schema.String.check(Schema.isMaxCodePoints(12)), classes: Schema.NonEmptyArray(DataClass).check(Schema.isUnique()) });

export type DataDeletionRequest = typeof DataDeletionRequest.Type;

export const HeldCause = Schema.Literals(["locked", "inUse", "fileError", "unknownClass", "rotationOpen"]);

export type HeldCause = typeof HeldCause.Type;

export const ClassResult = Schema.Union([
  Schema.Struct({ name: Schema.String, result: Schema.Literals(["erased", "retained"]) }),
  Schema.Struct({ name: Schema.String, result: Schema.Literal("held"), cause: HeldCause }),
]);

export type ClassResult = typeof ClassResult.Type;

export const DataDeletion = Schema.Struct({ account: Schema.String, state: Schema.Literals(["disconnected", "deleting", "erased"]), classes: Schema.Array(ClassResult), ...Unconfirmed });

export type DataDeletion = typeof DataDeletion.Type;
