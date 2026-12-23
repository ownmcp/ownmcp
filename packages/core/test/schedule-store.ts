import { Carrier } from "../../mirror/carrier.ts";
import { open } from "../../mirror/store.ts";
import { Effect } from "effect";
import { Reactivity } from "effect/reactivity";
import type { SqlClient } from "effect/sql";
import { limitMigrations } from "../limit-store.ts";
import { type Actor, makeScheduleStore, type ScheduleShape, type ScheduleStore, scheduleMigrations } from "../schedule-store.ts";
import { carrier } from "./journal-store.ts";
import { Rule, Schedule } from "../schedule.ts";

export type RuleInput = typeof Rule.Encoded;

export const shape: ScheduleShape<Rule, RuleInput> = { rule: Rule, closedDates: Schedule.fields.closedDates };

export const settingsKey = new Uint8Array(32).map((_, index) => (0x3c + index * 7) & 0xff);

export const owner: Actor = { principal: "local-user", entry: "cli" };
export const client: Actor = { principal: "profile-1", entry: "stdio" };

export const ruleOf = (fields: Partial<RuleInput> = {}): RuleInput => ({ weekdays: ["monday", "tuesday", "thursday", "friday"], start: "09:00", end: "16:00", zone: "Europe/Berlin", interval: 2, anchor: "2027-01-04", ...fields });

export interface Session {
  readonly generation?: "fresh" | "retained";
  readonly pairLimit?: number;
  readonly beforeRules?: Effect.Effect<void>;
}

const pausedBeforeRules = (sql: SqlClient.SqlClient, pause: Effect.Effect<void>): SqlClient.SqlClient => {
  return new Proxy(sql, {
    apply: (target, self, args: Parameters<SqlClient.SqlClient>) => {
      const statement: unknown = Reflect.apply(target, self, args);
      const [strings] = args;
      if (!Array.isArray(strings) || !strings.join("").includes("FROM schedule_rule") || !Effect.isEffect(statement)) return statement;
      return Effect.andThen(pause, statement);
    },
  });
};

export const withSchedule = <A, E, R>(file: string, use: (store: ScheduleStore<Rule, RuleInput>) => Effect.Effect<A, E, R>, session: Session = {}) =>
  Effect.scoped(
    Effect.gen(function* () {
      const sql = yield* open({ path: file, key: settingsKey, identity: "settings", generation: session.generation ?? "retained", migrations: { ...scheduleMigrations, ...limitMigrations } });
      const client = session.beforeRules === undefined ? sql : pausedBeforeRules(sql, session.beforeRules);
      return yield* use(makeScheduleStore(client, shape, { pairLimit: session.pairLimit ?? 32 }));
    }),
  ).pipe(Effect.provideService(Carrier, carrier), Effect.provide(Reactivity.layer));
