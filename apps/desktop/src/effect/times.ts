import type { CatalogError } from "@ownmcp.dev/contracts/errors";
import { AccountState } from "@ownmcp.dev/contracts/grant";
import { Rule, RuleAnswered, weekdayNames } from "@ownmcp.dev/contracts/schedule";
import type { LimitRow, ScheduleShown } from "@ownmcp.dev/contracts/settings";
import { DateTime, Effect, Fiber, Result, Schema, Stream } from "effect";
import { Command, Component, Subscription, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { engine } from "$lib/shell.ts";
import { LookForAccount } from "./accounts.ts";
import { failureText, missingAccount, type Place, places } from "./catalog.ts";
import { noteTimes } from "./halts.ts";
import { readLimits } from "./limits.ts";
import { failureLine, stoppedText } from "./pages/lines.ts";
import { inTurnResult, rereading } from "./pages/reads.ts";
import { panel, row, texts } from "./panel.ts";
import { reasons } from "./stores.ts";
import { Switch } from "./ui/switch.ts";
import { cn } from "./ui/utils.ts";

const copy = {
  title: "Active times",
  only: "Only act at these times",
  rule: (days: string, start: string, end: string, zone: string) => `${days}, ${start} to ${end}, ${zone.replaceAll("_", " ")}`,
  kinds: (kinds: string, rule: string) => `${kinds}: ${rule}`,
  never: (kinds: string) => `${kinds}: never`,
  closedOn: (days: string) => `Closed on ${days}`,
  more: (days: number) => (days === 1 ? "1 more day" : `${days} more days`),
  everyDay: "Every day",
  range: (first: string, last: string) => `${first} to ${last}`,
  weeks: (days: string, interval: number) => `${days} every ${interval} weeks`,
  closes: (day: string, time: string) => `Closes ${day} at ${time}`,
  opens: (day: string, time: string) => `Opens ${day} at ${time}`,
  today: "today",
  tomorrow: "tomorrow",
  elsewhere: "The active times were changed somewhere else, so your change was not saved. This page shows the current times.",
};

const loading: Place = { ...places.account, failed: "The active times of this account did not load." };

const changing: Place = {
  failed: "Changing the active times did not finish.",
  again: `Use the "${copy.only}" switch again.`,
  look: "The switch may already have changed. This page shows its real state within a minute.",
};

const RuleKept = Schema.Struct({ id: Schema.String, rule: RuleAnswered });

const isKept = Schema.is(Schema.Array(Schema.Struct({ ...RuleKept.fields, rule: Rule })));

const Known = Schema.Struct({
  on: Schema.Boolean,
  revision: Schema.String,
  rules: Schema.Array(Schema.Struct({ ...RuleKept.fields, sentence: Schema.String, moment: Schema.NullOr(Schema.String) })),
  never: Schema.NullOr(Schema.String),
  closed: Schema.NullOr(Schema.String),
});

type Known = typeof Known.Type;

type Next = NonNullable<ScheduleShown["rules"][number]["next"]>;

type Local = NonNullable<Next["opensAt"]>;

const dayLength = 86_400_000;

const listed = new Intl.ListFormat("en-GB");

const calendar = (options: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat("en-GB", { ...options, timeZone: "UTC" });

const weekday = calendar({ weekday: "long" });

const dated = calendar({ day: "numeric", month: "long" });

const datedWithYear = calendar({ day: "numeric", month: "long", year: "numeric" });

const month = calendar({ month: "long" });

const monthWithYear = calendar({ month: "long", year: "numeric" });

const yearOf = (day: number) => new Date(day * dayLength).getUTCFullYear();

const weekdays = weekdayNames.map((name) => ({ name, word: `${name.charAt(0).toUpperCase()}${name.slice(1)}` }));

const daysOf = ({ weekdays: chosen, interval }: RuleAnswered) => {
  const flags = weekdays.map(({ name }) => chosen.includes(name));
  const words = weekdays.flatMap(({ word }, index) => (flags[index] === true ? [word] : []));
  if (words.length === weekdays.length && interval === 1) return copy.everyDay;
  const [first, last] = [words.at(0), words.at(-1)];
  const together = flags.lastIndexOf(true) - flags.indexOf(true) === words.length - 1;
  const days = first !== undefined && last !== undefined && together && words.length > 2 ? copy.range(first, last) : listed.format(words);
  return interval === 1 ? days : copy.weeks(days, interval);
};

const sentenceOf = (rule: RuleAnswered, wordOf: (kind: string) => string) => {
  const sentence = copy.rule(daysOf(rule), rule.start, rule.end, rule.zone);
  return rule.classes === undefined ? sentence : copy.kinds(listed.format(rule.classes.map(wordOf)), sentence);
};

const dayIn = (zone: string, instant: DateTime.Utc, near: Local | null) => {
  const at = DateTime.toEpochMillis(instant);
  return Result.getOrElse(
    Result.try(() => {
      const parts = new Map(new Intl.DateTimeFormat("en-US", { timeZone: zone, year: "numeric", month: "numeric", day: "numeric" }).formatToParts(at).map(({ type, value }) => [type, Number(value)]));
      return Date.UTC(parts.get("year") ?? 0, (parts.get("month") ?? 1) - 1, parts.get("day")) / dayLength;
    }),
    () => Math.floor((at + (near === null ? 0 : Date.parse(`${near.local}Z`) - DateTime.toEpochMillis(near.at))) / dayLength),
  );
};

const dayText = (day: number, today: number) => {
  const ahead = day - today;
  if (ahead < 2) return ahead === 1 ? copy.tomorrow : copy.today;
  const at = day * dayLength;
  if (ahead < 7) return weekday.format(at);
  return yearOf(day) === yearOf(today) ? dated.format(at) : datedWithYear.format(at);
};

const momentOf = (zone: string, from: DateTime.Utc, { opensAt, closesAt }: Next) => {
  const open = closesAt !== null && (opensAt === null || DateTime.toEpochMillis(closesAt.at) < DateTime.toEpochMillis(opensAt.at));
  const local = open ? closesAt : opensAt;
  if (local === null) return null;
  const day = Math.floor(Date.parse(`${local.local}Z`) / dayLength);
  const time = local.local.slice(11);
  const today = dayIn(zone, from, local);
  if (!open) return copy.opens(dayText(day, today), time);
  return time === "00:00" ? copy.closes(dayText(day - 1, today), "24:00") : copy.closes(dayText(day, today), time);
};

const closedOf = (dates: ReadonlyArray<string>, today: number) => {
  const ahead = [...new Set(dates)].sort().map((date) => Date.parse(date) / dayLength).filter((day) => day >= today);
  const named = ahead.slice(0, 3);
  const more = ahead.length - named.length;
  const monthOf = (day: number) => (yearOf(day) === yearOf(today) ? month : monthWithYear).format(day * dayLength);
  const groups = [...new Set(named.map(monthOf))].map((name) => {
    const days = named.filter((day) => monthOf(day) === name).map((day) => String(new Date(day * dayLength).getUTCDate()));
    return `${more === 0 ? listed.format(days) : days.join(", ")} ${name}`;
  });
  return groups.length === 0 ? null : copy.closedOn(listed.format(more === 0 ? groups : [...groups, copy.more(more)]));
};

const timesOf = ({ on, revision, rules, closedDates, from }: ScheduleShown, limits: ReadonlyArray<LimitRow>): Known => {
  const kinds = limits.flatMap(({ key, name, label }) => (key === "class" && name !== null ? [{ name, word: label ?? name }] : []));
  const wordOf = (kind: string) => kinds.find(({ name }) => name === kind)?.word ?? kind;
  const without = kinds.filter(({ name }) => rules.every(({ rule }) => rule.classes?.includes(name) === false));
  return {
    on,
    revision,
    rules: rules.map(({ id, rule, next }) => ({ id, rule, sentence: sentenceOf(rule, wordOf), moment: next === null ? null : momentOf(rule.zone, from, next) })),
    never: rules.length === 0 || without.length === 0 ? null : copy.never(listed.format(without.map(({ word }) => word))),
    closed: closedOf(closedDates, Math.min(...rules.map(({ rule, next }) => dayIn(rule.zone, from, next?.opensAt ?? next?.closesAt ?? null)))),
  };
};

export const readSchedule = (account: string) => Effect.tap(Effect.scoped(Effect.flatMap(engine, (client) => client["schedule show"]({ account }))), (shown) => noteTimes(account, shown));

const readTimes = (account: string): Effect.Effect<Known | null, CatalogError> =>
  readSchedule(account).pipe(
    Effect.flatMap((shown) =>
      Effect.map(shown.rules.some(({ rule }) => rule.classes !== undefined) ? Effect.orElseSucceed(readLimits(account), () => []) : Effect.succeed([]), (limits) => timesOf(shown, limits)),
    ),
    Effect.catch((error) => (missingAccount(error) ? Effect.succeed(null) : Effect.fail(error))),
  );

const Note = Schema.Struct({ text: Schema.String, wanted: Schema.Boolean, failed: Schema.Boolean });

const TimesMessage = UiSchema.TaggedEnum({
  Read: { times: Schema.NullOr(Known) },
  Failed: { failure: Schema.NullOr(Schema.String) },
  Toggled: { on: Schema.Boolean },
  Changed: { wanted: Schema.Boolean, revision: Schema.NullOr(Schema.String), note: Schema.NullOr(Note), read: Schema.NullOr(Schema.Struct({ times: Schema.NullOr(Known) })) },
});

class ChangeTimes extends Command.Service<ChangeTimes>()("ownmcp/ChangeTimes", {
  args: { account: Schema.String, on: Schema.Boolean, revision: Schema.String, rules: Schema.Array(RuleKept) },
  success: TimesMessage,
}) {
  static readonly layer = this.toLayer(({ account, on, revision, rules }) =>
    Effect.gen(function* () {
      const kept = isKept(rules) ? rules : null;
      if (on && kept === null) return TimesMessage.Changed({ wanted: on, revision: null, note: { text: reasons.newer_version, wanted: on, failed: true }, read: null });
      const change = Effect.scoped(Effect.flatMap(engine, (client) => (kept !== null && on ? client["schedule set"]({ account, rules: kept, on, expectedRevision: revision }) : client["schedule off"]({ account, expectedRevision: revision }))));
      const done = yield* Effect.result(Effect.flatMap(Effect.forkDetach(change), Fiber.join));
      const answer = yield* inTurnResult(readTimes(account));
      const read = Result.isSuccess(answer) ? { times: answer.success } : null;
      if (Result.isSuccess(done)) return TimesMessage.Changed({ wanted: on, revision: done.success.revision, note: null, read });
      const elsewhere = done.failure._tag === "SettingsConflict" && read !== null;
      return TimesMessage.Changed({ wanted: on, revision: null, note: { text: elsewhere ? copy.elsewhere : failureText(done.failure, changing), wanted: on, failed: !elsewhere }, read });
    }),
  );
}

const line = "flex min-h-14 items-center px-4 py-2 text-sm leading-5";

const Model = Schema.Struct({ times: Schema.NullOr(Known), gone: Schema.Boolean, unread: Schema.NullOr(Schema.String), pending: Schema.NullOr(Schema.Boolean), note: Schema.NullOr(Note) });

const standing = (note: typeof Note.Type | null, times: Known | null) => (note?.wanted === times?.on ? null : note);

export const TimesNoDeps = Html.component({
  name: "Times",
  props: Schema.Struct({ account: Schema.String, state: AccountState, waits: Schema.Boolean }),
  model: Model,
  message: TimesMessage,
}).make({
  init: () => ({ times: null, gone: false, unread: null, pending: null, note: null }),
  update: ($, message) => {
    const { times: before, gone, pending, note } = $.model;
    const seek = LookForAccount.make({}).pipe(Command.asNoop);
    return TimesMessage.match(message, {
      Read: ({ times }) => (times === null ? $.evolve({ gone: true, unread: null }).run(seek) : $.evolve({ times, gone: false, unread: null, note: standing(note, times) })),
      Failed: ({ failure }) => $.evolve({ unread: failure === stoppedText ? null : failure }),
      Toggled: ({ on }) =>
        before === null || pending !== null || gone
          ? $
          : $.evolve({ pending: on, note: null }).run(ChangeTimes.make({ account: $.props.account, on, revision: before.revision, rules: before.rules.map(({ id, rule }) => ({ id, rule })) })),
      Changed: ({ wanted, revision, note, read }) => {
        const answered = before === null || revision === null ? before : { ...before, on: wanted, revision };
        const times = read?.times ?? answered;
        const changed = $.evolve({ times, pending: null, note: standing(note, times), ...(read === null ? {} : { gone: read.times === null, unread: null }) });
        return read?.times === null ? changed.run(seek) : changed;
      },
    });
  },
  subscriptions: ({ props: { account, state } }) => [
    Subscription.make(
      `times ${account} ${state}`,
      rereading(readTimes(account), loading).pipe(Stream.map((read) => ("failure" in read ? TimesMessage.Failed({ failure: read.failure }) : TimesMessage.Read({ times: read.answer })))),
    ),
  ],
  view: (h, { times, gone, unread, pending, note }) => {
    if (times === null ? unread === null : times.rules.length === 0) return h.div.class("contents");
    const { state, waits } = h.props;
    return h.section.attrs({ "aria-labelledby": "account-times", "data-part": "times" }).class("flex flex-col gap-2").children(
      h.h2.attr("id", "account-times").class("text-muted-foreground text-xs leading-4 font-medium").children(copy.title),
      times === null
        ? null
        : panel(h).class("@container").children(
            row(h).children(
              texts(h).children(
                h.label.attr("for", "account-times-only").class("text-sm leading-5 font-medium").children(copy.only),
                note === null ? null : h.p.attr("role", note.failed ? "alert" : "status").class(cn("text-xs leading-4 text-pretty", note.failed ? "text-destructive" : "text-muted-foreground")).children(note.text),
              ),
              Switch(h, {
                props: { checked: pending ?? times.on, readOnly: pending !== null || waits || gone },
                onToggle: ({ checked }) => TimesMessage.Toggled({ on: checked }),
                class: "data-readonly:cursor-not-allowed data-readonly:opacity-50",
              }).attr("id", "account-times-only"),
            ),
            h.ul.attr("role", "list").class("divide-y").children(
              times.rules.map(({ id, sentence, moment }) =>
                h.li.key(id).class("flex min-h-14 flex-col justify-center gap-x-3 px-4 py-2 text-sm leading-5 @lg:flex-row @lg:items-center").children(
                  h.p.class("min-w-0 grow wrap-break-word @lg:basis-0").children(sentence),
                  moment === null || !times.on || state !== "active" ? null : h.p.class("text-muted-foreground shrink-0").children(moment),
                ),
              ),
              times.never === null || !times.on ? null : h.li.key("never").class(line).children(h.p.class("min-w-0 wrap-break-word").children(times.never)),
              times.closed === null || !times.on ? null : h.li.key("closed").class(line).children(h.p.class("min-w-0 wrap-break-word").children(times.closed)),
            ),
          ),
      unread === null ? null : failureLine(h, unread),
    );
  },
});

export const Times = TimesNoDeps.pipe(Component.provide([ChangeTimes.layer]));
