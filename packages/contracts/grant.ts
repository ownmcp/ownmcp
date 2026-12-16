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
  tools: Schema.Union([Schema.Struct({ kind: Schema.Literal("all") }), Schema.Struct({ kind: Schema.Literals(["allExcept", "named"]), names: Names })]),
  entries: Schema.Array(Entry),
});

export type Grant = typeof Grant.Type;
