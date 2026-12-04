import { Schema } from "effect";

export const ProfileId = Schema.String.check(Schema.isPattern(/^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/u));

export const defaultProfile = "default";
