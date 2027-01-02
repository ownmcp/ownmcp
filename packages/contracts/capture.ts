import { Schema } from "effect";
import { HeldCause } from "./account-data.ts";
import { AccountSelector } from "./connect.ts";

export const CaptureSite = Schema.String.check(Schema.isMaxCodePoints(261));

export const RecordingId = Schema.String.check(Schema.isMaxCodePoints(64));

export const CaptureDelete = Schema.Struct({ account: Schema.optionalKey(AccountSelector), site: Schema.optionalKey(CaptureSite), recording: Schema.optionalKey(RecordingId) });

export type CaptureDelete = typeof CaptureDelete.Type;

const held = { bytes: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)), opens: Schema.Boolean };

export const CaptureOwner = Schema.Union([Schema.Struct({ account: Schema.String, ...held }), Schema.Struct({ site: Schema.String, ...held })]);

export type CaptureOwner = typeof CaptureOwner.Type;

export const CaptureDeletion = Schema.Struct({
  deletion: Schema.NullOr(Schema.Union([Schema.Struct({ result: Schema.Literal("erased") }), Schema.Struct({ result: Schema.Literal("held"), cause: HeldCause })])),
  owners: Schema.Array(CaptureOwner),
});

export type CaptureDeletion = typeof CaptureDeletion.Type;
