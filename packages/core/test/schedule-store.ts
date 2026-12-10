import { Carrier } from "../../mirror/carrier.ts";
import { open } from "../../mirror/store.ts";
import { Effect } from "effect";
import { Reactivity } from "effect/reactivity";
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
}

export const withSchedule = <A, E, R>(file: string, use: (store: ScheduleStore<Rule, RuleInput>) => Effect.Effect<A, E, R>, session: Session = {}) =>
  Effect.scoped(
    Effect.gen(function* () {
      const sql = yield* open({ path: file, key: settingsKey, identity: "settings", generation: session.generation ?? "retained", migrations: scheduleMigrations });
      return yield* use(makeScheduleStore(sql, shape, { pairLimit: session.pairLimit ?? 32 }));
    }),
  ).pipe(Effect.provideService(Carrier, carrier), Effect.provide(Reactivity.layer));
