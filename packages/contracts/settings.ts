import { Schema } from "effect";
import { Registration } from "./grant.ts";
import { ActionClass, CalendarDate, Rule, RuleAnswered } from "./schedule.ts";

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
  history: Schema.Literals(["retained", "capacity", "unsupported"]),
});

export const LimitReceipt = Schema.Struct({
  ...receiptFields,
  action: Schema.Literals(["set", "restore"]),
  key: LimitKey,
  name: Schema.NullOr(Schema.String),
  history: Schema.Literals(["retained", "capacity"]),
});

export const RuleEntry = Schema.Struct({ id: Schema.String, revision: Revision, rule: RuleAnswered });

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

const MadeBy = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("owner") }),
  Schema.Struct({ kind: Schema.Literal("assistant"), profile: Schema.String }),
  Schema.Struct({ kind: Schema.Literal("registration"), ...Registration.fields }),
  Schema.Struct({ kind: Schema.Literal("otherAssistant") }),
]);

export type MadeBy = typeof MadeBy.Type;

const changeFields = {
  change: Schema.String,
  account: Account,
  before: Revision,
  after: Revision,
  at: Schema.DateTimeUtcFromString,
  by: MadeBy,
  reverses: Schema.NullOr(Schema.String),
};

const retained = <S extends Schema.Top>(value: S) => ({ history: Schema.Literal("retained"), values: Schema.Struct({ before: value, after: value }), isHead: Schema.Boolean });

const capacity = { history: Schema.Literal("capacity") };

const limitFields = { ...changeFields, setting: Schema.Literal("limit"), action: Schema.Literals(["set", "restore"]), key: LimitKey, name: Schema.NullOr(Schema.String) };

const ruleFields = { ...changeFields, setting: Schema.Literal("schedule"), action: Schema.Literals(["setRule", "restore"]), ruleId: Schema.String };

export const ActivityChange = Schema.Union([
  Schema.Struct({ ...limitFields, ...retained(Limit) }),
  Schema.Struct({ ...limitFields, ...capacity }),
  Schema.Struct({ ...ruleFields, ...retained(RuleAnswered) }),
  Schema.Struct({ ...ruleFields, ...capacity }),
  Schema.Struct({ ...changeFields, setting: Schema.Literal("schedule"), action: Schema.Literals(["replace", "off"]), ruleId: Schema.Null, history: Schema.Literal("unsupported") }),
]);

export type ActivityChange = typeof ActivityChange.Type;

export const ActivityList = Schema.Struct({ account: Account, limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100 }))), cursor: Schema.optionalKey(Schema.String) });

export type ActivityList = typeof ActivityList.Type;

export const ActivityPage = Schema.Struct({ changes: Schema.Array(ActivityChange), cursor: Schema.NullOr(Schema.String) });

export type ActivityPage = typeof ActivityPage.Type;

const Instant = Schema.DateTimeUtcFromString;

const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

export const ScheduleShow = Schema.Struct({ account: Account, classes: Schema.optionalKey(Schema.NonEmptyArray(ActionClass)), from: Schema.optionalKey(Instant), until: Schema.optionalKey(Instant) });

export type ScheduleShow = typeof ScheduleShow.Type;

export const LocalInstant = Schema.Struct({ at: Instant, local: Schema.String, offset: Schema.String });

export const RuleShown = Schema.Struct({ ...RuleEntry.fields, next: Schema.NullOr(Schema.Struct({ opensAt: Schema.NullOr(LocalInstant), closesAt: Schema.NullOr(LocalInstant) })) });

export const ScheduleAdmission = Schema.Union([
  Schema.Struct({ open: Schema.Literal(true), closesAt: Schema.NullOr(Instant) }),
  Schema.Struct({ open: Schema.Literal(false), opensAt: Instant }),
  Schema.Struct({ open: Schema.Literal(false), reason: Schema.Literals(["noRule", "noJointOpening"]) }),
]);

export const ScheduleShown = Schema.Struct({
  ...ScheduleView.fields,
  rules: Schema.Array(RuleShown),
  from: Instant,
  until: Instant,
  windows: Schema.optionalKey(Schema.Array(Schema.Struct({ from: Instant, until: Instant }))),
  admission: Schema.optionalKey(ScheduleAdmission),
});

export type ScheduleShown = typeof ScheduleShown.Type;

export const LimitShow = Schema.Struct({ account: Account });

export const Period = Schema.Literals(["utcDay", "utcWeek"]);

export type Period = typeof Period.Type;

export const LimitRow = Schema.Struct({
  key: LimitKey,
  name: Schema.NullOr(Schema.String),
  label: Schema.NullOr(Schema.String),
  window: Schema.Literals(["minute", "day", ...Period.literals]),
  configured: Schema.Struct({ limit: Limit, revision: Revision }),
  maximum: Limit,
  effective: Count,
  shared: Schema.Boolean,
  spent: Count,
  spentReason: Schema.optionalKey(Schema.Literals(["journal_renewed", "deleted_account"])),
  remaining: Count,
  scope: Schema.Literal("install"),
  resetAt: Schema.NullOr(Instant),
});

export type LimitRow = typeof LimitRow.Type;

export const LimitShown = Schema.Struct({ account: Account, limits: Schema.Array(LimitRow) });

export type LimitShown = typeof LimitShown.Type;
