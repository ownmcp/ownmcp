import { Effect, Schema } from "effect";
import { ProfileId } from "./profile.ts";

export const Level = Schema.Literals(["none", "read", "readWrite"]);

export type Level = typeof Level.Type;

const absent = Schema.optionalKey(Schema.Never);

export const Principal = Schema.Union([Schema.Struct({ entry: Schema.Literal("stdio"), profile: ProfileId }), Schema.Struct({ entry: Schema.Literal("desktop"), profile: absent })]);

export type Principal = typeof Principal.Type;

const Names = Schema.Array(Schema.String);

const held = { integration: Schema.String, level: Level, exceptions: Names };

export const Entry = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("account").pipe(Schema.withDecodingDefaultKey(Effect.succeed("account" as const))), account: Schema.String, ...held }),
  Schema.Struct({ kind: Schema.Literal("connection"), connection: Schema.String, ...held }),
]);

export type Entry = typeof Entry.Type;

export const Grant = Schema.Struct({
  principal: Principal,
  selection: Schema.Union([Schema.Struct({ kind: Schema.Literal("allAccounts"), defaultLevel: Level }), Schema.Struct({ kind: Schema.Literal("namedAccounts") })]),
  newTools: Schema.Literals(["level", "off"]),
  known: Names,
  entries: Schema.Array(Entry),
});

export type Grant = typeof Grant.Type;

const AccountResource = Schema.Struct({ kind: Schema.Literal("account"), account: Schema.String, integration: Schema.String });

export const Resource = Schema.Union([AccountResource, Schema.Struct({ kind: Schema.Literal("connection"), connection: Schema.String, integration: Schema.String })]);

export type Resource = typeof Resource.Type;

export const GrantRevision = Schema.String;

export const GrantEdit = Schema.Struct({ accepted: Schema.Array(Schema.Struct({ resource: Resource, names: Names })), removed: Schema.Array(AccountResource) });

export type GrantEdit = typeof GrantEdit.Type;

export const GrantSave = Schema.Struct({ grant: Grant, expectedRevision: GrantRevision, edit: GrantEdit });

export type GrantSave = typeof GrantSave.Type;

export const GrantAccess = Schema.Struct({ grant: Grant, revision: GrantRevision });

export type GrantAccess = typeof GrantAccess.Type;
