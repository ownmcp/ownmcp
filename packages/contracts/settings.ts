import { Schema } from "effect";
import { CalendarDate, Rule } from "./schedule.ts";

export const LimitKey = Schema.Literals(["class", "route", "day"]);

export type LimitKey = typeof LimitKey.Type;

const Account = Schema.String;

const Revision = Schema.String;

const Limit = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }));

const Unchanged = Schema.Struct({ status: Schema.Literal("unchanged"), revision: Revision });

const Applied = Schema.Literal("applied");

const receiptFields = {
  change: Schema.String,
  account: Account,
  before: Revision,
  after: Revision,
  principal: Schema.String,
  entry: Schema.String,
  at: Schema.DateTimeUtcFromString,
  reverses: Schema.NullOr(Schema.String),
};

export const ScheduleReceipt = Schema.Struct({
  ...receiptFields,
  action: Schema.Literals(["setRule", "replace", "off", "restore"]),
  ruleId: Schema.NullOr(Schema.String),
  history: Schema.Literals(["retained", "capacity", "none"]),
});

export const LimitReceipt = Schema.Struct({
  ...receiptFields,
  action: Schema.Literals(["set", "restore"]),
  key: LimitKey,
  name: Schema.NullOr(Schema.String),
  history: Schema.Literals(["retained", "capacity"]),
});

export const RuleEntry = Schema.Struct({ id: Schema.String, revision: Revision, rule: Rule });

export const ScheduleView = Schema.Struct({ account: Account, on: Schema.Boolean, closedDates: Schema.Array(CalendarDate), rules: Schema.Array(RuleEntry), revision: Revision });

export const ScheduleChange = Schema.Union([
  Unchanged,
  Schema.Struct({ status: Applied, revision: Revision, rule: RuleEntry, receipt: ScheduleReceipt }),
  Schema.Struct({ status: Applied, revision: Revision, schedule: ScheduleView, receipt: ScheduleReceipt }),
]);

export type ScheduleChange = typeof ScheduleChange.Type;

export const LimitChange = Schema.Union([Unchanged, Schema.Struct({ status: Applied, revision: Revision, limit: Limit, receipt: LimitReceipt })]);

export type LimitChange = typeof LimitChange.Type;

export const ScheduleRestore = Schema.Struct({ account: Account, ruleId: Schema.String, expectedRevision: Revision, reverses: Schema.String, rule: Schema.optionalKey(Rule) });

export const ScheduleRuleEdit = Schema.Struct({ account: Account, ruleId: Schema.String, rule: Rule, expectedRevision: Revision });

export const ScheduleReplacement = Schema.Struct({
  account: Account,
  rules: Schema.Array(Schema.Struct({ id: Schema.optionalKey(Schema.String), rule: Rule })),
  expectedRevision: Revision,
  on: Schema.optionalKey(Schema.Boolean),
  closedDates: Schema.optionalKey(Schema.Array(CalendarDate)),
});

export const ScheduleSet = Schema.Union([ScheduleRestore, ScheduleRuleEdit, ScheduleReplacement]);

export type ScheduleSet = typeof ScheduleSet.Type;

export const ScheduleOff = Schema.Struct({ account: Account, expectedRevision: Revision });

export const LimitRestore = Schema.Struct({ account: Account, key: LimitKey, name: Schema.optionalKey(Schema.String), expectedRevision: Revision, reverses: Schema.String, limit: Schema.optionalKey(Limit) });

export const LimitEdit = Schema.Struct({ account: Account, key: LimitKey, name: Schema.optionalKey(Schema.String), limit: Limit, expectedRevision: Revision });

export const LimitSet = Schema.Union([LimitRestore, LimitEdit]);

export type LimitSet = typeof LimitSet.Type;
