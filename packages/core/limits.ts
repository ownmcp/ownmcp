import { Clock, DateTime, Effect, Option, Result } from "effect";
import type { Budget, Journal, LimitKey } from "./journal.ts";
import type { Classes } from "./schedule.ts";

export interface Role {
  readonly class: string;
  readonly route: string;
  readonly weight: number;
  readonly requests: number;
}

export interface Task {
  readonly account: string;
  readonly roles: readonly [Role, ...Array<Role>];
  readonly answer: "origin" | "mirror";
  readonly fresh: boolean;
}

export interface Balance {
  readonly limit: number;
  readonly effective: number;
  readonly shared: boolean;
  readonly spent: number;
  readonly taken?: number;
  readonly renewedUntil?: number;
}

export interface RouteBalance extends Balance {
  readonly resetAt: number | null;
}

export interface Balances {
  readonly class: Balance;
  readonly route: RouteBalance;
  readonly day: Balance;
}

export interface Names {
  readonly class: string;
  readonly route: string;
}

export type Short = { readonly _tag: "Short"; readonly key: LimitKey; readonly name: string | null; readonly shared: boolean; readonly resetAt: Option.Option<DateTime.Utc> };

export type Admit = { readonly _tag: "Admit"; readonly classes: Classes } | { readonly _tag: "Mirror" };

export interface AdmissionInput<E> {
  readonly at: DateTime.Utc;
  readonly budget: Budget;
  readonly schedule: (classes: Classes) => Result.Result<unknown, E>;
  readonly balances: (names: Names) => Balances;
}

export const classesOf = (task: Task): Classes => {
  const [first, ...rest] = [...new Set(task.roles.map((role) => role.class))];
  return [first ?? task.roles[0].class, ...rest];
};

const summed = (roles: ReadonlyArray<Role>, keyOf: (role: Role) => string, amountOf: (role: Role) => number) => {
  const sums = new Map<string, { readonly role: Role; readonly amount: number }>();
  for (const role of roles) {
    const key = keyOf(role);
    sums.set(key, { role: sums.get(key)?.role ?? role, amount: (sums.get(key)?.amount ?? 0) + amountOf(role) });
  }
  return [...sums.values()];
};

const resetOf = (window: (at: number) => { readonly end: number }, at: number) => Option.some(DateTime.makeUnsafe(window(at).end));

const short = (key: LimitKey, name: string | null, balance: Balance, resetAt: Option.Option<DateTime.Utc>): Short => ({ _tag: "Short", key, name, shared: balance.shared, resetAt });

export const admitTask = <E>(task: Task, input: AdmissionInput<E>): Result.Result<Admit, E | Short> => {
  if (task.answer === "mirror" && !task.fresh) return Result.succeed({ _tag: "Mirror" });
  const classes = classesOf(task);
  const verdict = input.schedule(classes);
  if (Result.isFailure(verdict)) return Result.fail(verdict.failure);
  const at = DateTime.toEpochMillis(input.at);
  for (const { role, amount } of summed(task.roles, (role) => role.class, (role) => role.weight)) {
    const balance = input.balances(role).class;
    if (balance.spent + amount > balance.effective) return Result.fail(short("class", role.class, balance, resetOf(input.budget.classWindow, at)));
  }
  for (const { role, amount } of summed(task.roles, (role) => role.route, (role) => role.requests)) {
    const balance = input.balances(role).route;
    if (balance.spent + amount > balance.effective) return Result.fail(short("route", role.route, balance, Option.none()));
  }
  const day = input.balances(task.roles[0]).day;
  if (day.spent + task.roles.reduce((total, role) => total + role.requests, 0) > day.effective) return Result.fail(short("day", null, day, resetOf(input.budget.dayWindow, at)));
  return Result.succeed({ _tag: "Admit", classes });
};

export interface LimitRow {
  readonly key: LimitKey;
  readonly name: string | null;
  readonly configured: { readonly limit: number; readonly revision: string };
  readonly effective: number;
  readonly shared: boolean;
  readonly spent: number;
  readonly remaining: number;
  readonly scope: "install";
  readonly resetAt: Option.Option<DateTime.Utc>;
}

export interface LimitShowInput {
  readonly at: DateTime.Utc;
  readonly budget: Budget;
  readonly names: Names;
  readonly balances: Balances;
  readonly revisions: { readonly [K in LimitKey]: string };
}

export const limitShow = ({ at, budget, names, balances, revisions }: LimitShowInput): readonly [LimitRow, LimitRow, LimitRow] => {
  const millis = DateTime.toEpochMillis(at);
  const row = (key: LimitKey, name: string | null, resetAt: Option.Option<DateTime.Utc>): LimitRow => ({
    key,
    name,
    configured: { limit: balances[key].limit, revision: revisions[key] },
    effective: balances[key].effective,
    shared: balances[key].shared,
    spent: balances[key].spent,
    remaining: Math.max(0, balances[key].effective - balances[key].spent),
    scope: "install",
    resetAt,
  });
  return [row("class", names.class, resetOf(budget.classWindow, millis)), row("route", names.route, Option.none()), row("day", null, resetOf(budget.dayWindow, millis))];
};

export const showLimits = (journal: Journal, budget: Budget, account: string, names: Names, revisions: LimitShowInput["revisions"]) =>
  Effect.gen(function* () {
    const at = DateTime.makeUnsafe(yield* Clock.currentTimeMillis);
    return limitShow({ at, budget, names, balances: yield* journal.balances(account, budget, names), revisions });
  });
