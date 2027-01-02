import { RegistryEntry } from "@ownmcp.dev/format/registry";
import { Schema } from "effect";
import { buildIdPattern, targets } from "../version.ts";

export const privatePrefix = "private-";

export const PrivateId = RegistryEntry.fields.id.check(Schema.isStartingWith(privatePrefix));

const PrivateGeneration = Schema.String.check(Schema.isPattern(/^[0-9a-f]{16}$/u));

const AuthorityClass = Schema.Literals(["confined", "unconfined"]);

export const PrivateRecord = Schema.Struct({
  format: Schema.Literal("ownmcp-private-bridge@1"),
  id: PrivateId,
  selected: PrivateGeneration,
  previous: Schema.optionalKey(PrivateGeneration),
  authority: AuthorityClass,
});
export type PrivateRecord = typeof PrivateRecord.Type;

export const PrivateReceipt = Schema.Struct({
  format: Schema.Literal("ownmcp-private-receipt@1"),
  generation: PrivateGeneration,
  commit: Schema.String.check(Schema.isPattern(/^[0-9a-f]{40}$/u)),
  files: Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/u)),
  build: Schema.Struct({ target: Schema.Literals([...targets, "development"]), id: Schema.String.check(Schema.isPattern(buildIdPattern)) }),
  authority: AuthorityClass,
  tools: Schema.Record(Schema.String, Schema.Literals(["read", "write"])),
});
export type PrivateReceipt = typeof PrivateReceipt.Type;
