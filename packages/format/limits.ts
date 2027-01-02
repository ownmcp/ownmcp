import type { RecipeDocument } from "./document.ts";

type Limits = RecipeDocument["limits"];

const newRoute = 20;

export const standardLimits: Limits = {
  classes: { read: { window: "utcDay", recommended: 200, maximum: 1000 }, change: { window: "utcDay", recommended: 20, maximum: 50 } },
  routes: { api: { perMinute: newRoute } },
  accountPerDay: 1000,
};

const own = <V>(record: { readonly [name: string]: V }, name: string): V | undefined => (Object.hasOwn(record, name) ? record[name] : undefined);

const isLooser = (limit: Limits["classes"][string], bound: Limits["classes"][string] | undefined) =>
  bound === undefined || limit.window !== bound.window || limit.recommended > bound.recommended || limit.maximum > bound.maximum || (limit.apartSeconds ?? 0) < (bound.apartSeconds ?? 0);

export const limitsAbove = (limits: Limits, released: Limits = standardLimits): ReadonlyArray<ReadonlyArray<string>> => [
  ...Object.entries(limits.classes).flatMap(([name, limit]) => (isLooser(limit, own(released.classes, name) ?? own(standardLimits.classes, name)) ? [["classes", name]] : [])),
  ...Object.entries(limits.routes).flatMap(([name, { perMinute }]) => (perMinute > (own(released.routes, name)?.perMinute ?? newRoute) ? [["routes", name]] : [])),
  ...(limits.accountPerDay > released.accountPerDay ? [["accountPerDay"]] : []),
];
