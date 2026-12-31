import { Schema } from "effect";
import { JsonPointer } from "./errors.ts";
import { Schedule, ScheduleAnswered } from "./schedule.ts";
import { LimitEdit, LimitRow } from "./settings.ts";

export const portableFormat = "ownmcp-settings";

export const portableVersion = 1;

const target = { key: LimitEdit.fields.key, name: LimitRow.fields.name };

export const PortableLimit = Schema.Struct({ ...target, limit: LimitEdit.fields.limit });

export type PortableLimit = typeof PortableLimit.Type;

export const PortableAccount = Schema.Struct({
  account: Schema.String,
  integration: Schema.String,
  label: Schema.String,
  limits: Schema.optionalKey(Schema.Array(PortableLimit)),
  schedule: Schema.optionalKey(Schedule),
});

export type PortableAccount = typeof PortableAccount.Type;

export const PortableSettings = Schema.Struct({ format: Schema.Literal(portableFormat), version: Schema.Literal(portableVersion), accounts: Schema.Array(PortableAccount) });

export type PortableSettings = typeof PortableSettings.Type;

export const SettingsExported = Schema.Struct({ ...PortableSettings.fields, accounts: Schema.Array(Schema.Struct({ ...PortableAccount.fields, schedule: Schema.optionalKey(ScheduleAnswered) })) });

export const ImportSkip = Schema.Literals(["unknownAccount", "uncoveredAccount", "unknownLimit", "conflict", "labelsNotImported", "storeLocked", "storageFull", "notSaved"]);

export type ImportSkip = typeof ImportSkip.Type;

export const ImportOutcome = Schema.Union([
  Schema.Struct({ status: Schema.Literal("applied"), change: Schema.String }),
  Schema.Struct({ status: Schema.Literal("unchanged") }),
  Schema.Struct({ status: Schema.Literal("skipped"), reason: ImportSkip }),
  Schema.Struct({ status: Schema.Literal("refused"), text: Schema.String, paths: Schema.Array(JsonPointer) }),
]);

export type ImportOutcome = typeof ImportOutcome.Type;

export const ImportItem = Schema.Union([
  Schema.Struct({ setting: Schema.Literal("limit"), ...target, outcome: ImportOutcome }),
  Schema.Struct({ setting: Schema.Literals(["schedule", "label"]), outcome: ImportOutcome }),
]);

export type ImportItem = typeof ImportItem.Type;

export const ImportedAccount = Schema.Struct({
  account: Schema.String,
  label: Schema.String,
  items: Schema.Array(ImportItem),
  accountsHere: Schema.optionalKey(Schema.Array(Schema.Struct({ account: Schema.String, label: Schema.String }))),
});

export type ImportedAccount = typeof ImportedAccount.Type;

export const SettingsImported = Schema.Struct({ accounts: Schema.Array(ImportedAccount) });

export type SettingsImported = typeof SettingsImported.Type;
