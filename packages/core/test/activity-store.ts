import { Effect } from "effect";
import type { SqlClient } from "effect/sql";
import { makeActivity } from "../activity.ts";
import type { InstallationHistory } from "../history.ts";
import { type LimitStore, type LimitTarget, makeLimitStore } from "../limit-store.ts";
import { Rule } from "../schedule.ts";
import { type Actor, makeScheduleStore, type ScheduleStore } from "../schedule-store.ts";
import { boundsOf, settingsMigrations, withSettings } from "./limit-store.ts";
import { type RuleInput, shape } from "./schedule-store.ts";

export interface Pause {
  readonly statement: string;
  readonly pause: Effect.Effect<void>;
}

export interface SettingsSession {
  readonly generation?: "fresh" | "retained";
  readonly installation?: InstallationHistory;
  readonly before?: Pause;
  readonly after?: Pause;
}

export interface SettingsStores {
  readonly sql: SqlClient.SqlClient;
  readonly limits: LimitStore;
  readonly schedule: ScheduleStore<Rule, RuleInput>;
  readonly activity: ReturnType<typeof makeActivity>;
}

const paused = (sql: SqlClient.SqlClient, before: Pause | undefined, after: Pause | undefined): SqlClient.SqlClient =>
  new Proxy(sql, {
    apply: (target, self, args: Parameters<SqlClient.SqlClient>) => {
      const made: unknown = Reflect.apply(target, self, args);
      const [strings] = args;
      if (!Array.isArray(strings) || !Effect.isEffect(made)) return made;
      const text = strings.join("");
      const opened = before !== undefined && text.includes(before.statement) ? Effect.andThen(before.pause, made) : made;
      return after !== undefined && text.includes(after.statement) ? Effect.tap(opened, () => after.pause) : opened;
    },
  });

export const withActivity = <A, E, R>(file: string, use: (stores: SettingsStores) => Effect.Effect<A, E, R>, { generation = "retained", installation, before, after }: SettingsSession = {}) =>
  withSettings(file, settingsMigrations, generation, (opened) => {
    const sql = before === undefined && after === undefined ? opened : paused(opened, before, after);
    const options = { pairLimit: 32, ...(installation === undefined ? {} : { installation }) };
    return use({ sql, limits: makeLimitStore(sql, { ...options, boundsOf: boundsOf(200) }), schedule: makeScheduleStore(sql, shape, options), activity: makeActivity(sql, Rule) });
  });

export const limitTo = ({ limits }: SettingsStores, target: LimitTarget, limit: number, actor: Actor) =>
  Effect.gen(function* () {
    const { revision } = yield* limits.show(target);
    const change = yield* limits.set({ ...target, limit, expectedRevision: revision }, actor);
    return change.status === "applied" ? change.receipt.change : "";
  });

export const ruleTo = ({ schedule }: SettingsStores, account: string, ruleId: string, rule: RuleInput, actor: Actor) =>
  Effect.gen(function* () {
    const view = yield* schedule.show(account);
    const change = yield* schedule.setRule({ account, ruleId, rule, expectedRevision: view.rules.find(({ id }) => id === ruleId)?.revision ?? "" }, actor);
    return change.status === "applied" ? change.receipt.change : "";
  });

export const rulesTo = ({ schedule }: SettingsStores, account: string, rules: ReadonlyArray<{ readonly id?: string; readonly rule: RuleInput }>, actor: Actor) =>
  Effect.gen(function* () {
    const { revision } = yield* schedule.show(account);
    const change = yield* schedule.replace({ account, rules, expectedRevision: revision }, actor);
    return change.status === "applied" ? change.receipt.change : "";
  });
