import { Schema } from "effect";

export const ProfileId = Schema.String.check(Schema.isPattern(/^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/u));

export const defaultProfile = "default";

export const ClosedProfile = Schema.Struct({ id: ProfileId, returning: Schema.Array(Schema.String), unread: Schema.Array(Schema.String) });

export type ClosedProfile = typeof ClosedProfile.Type;

export const InstallationId = Schema.String.check(Schema.isPattern(/^[a-z2-7]{26}$/u));
