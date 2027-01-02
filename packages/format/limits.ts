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

const chargesIn = ({ operations, pages = {}, presses = {} }: RecipeDocument) => [
  ...Object.entries(operations).map(([id, { method, origin, path, effect, ...charge }]) => ({ at: ["operations", id], address: [method, origin, path], writes: effect === "write", charge })),
  ...Object.entries(pages).map(([id, { origin, path, ...charge }]) => ({ at: ["pages", id], address: ["page", origin, path], writes: false, charge })),
  ...Object.entries(presses).map(([id, { origin, path, effect, ...charge }]) => ({ at: ["presses", id], address: ["press", origin, path], writes: effect === "write", charge })),
];

type Charged = ReturnType<typeof chargesIn>[number];

const addressOf = ({ address }: Charged) => address.join(" ").replaceAll(/\{[^}]*\}/gu, "{}");

const sameIn = (released: ReadonlyArray<Charged>, charged: Charged) => {
  const there = released.filter((other) => addressOf(other) === addressOf(charged));
  return [there.filter(({ at }) => at.join() === charged.at.join()), there.filter(({ writes }) => writes === charged.writes), there].find(({ length }) => length > 0);
};

const costsAtLeast = ({ charge }: Charged, { charge: bound }: Charged) =>
  charge.class === bound.class && charge.route === bound.route && charge.weight >= bound.weight && (bound.furtherClasses ?? []).every((name) => charge.furtherClasses?.includes(name) === true);

const isForReads = (released: ReadonlyArray<Charged>, name: string) => {
  const users = released.filter(({ charge }) => charge.class === name);
  return users.length === 0 ? name === "read" : users.every(({ writes }) => !writes);
};

export const limitsAbove = (document: RecipeDocument, released?: RecipeDocument): ReadonlyArray<ReadonlyArray<string>> => {
  const { limits } = document;
  const bound = released?.limits ?? standardLimits;
  const charges = released === undefined ? [] : chargesIn(released);
  return [
    ...Object.entries(limits.classes).flatMap(([name, limit]) => (isLooser(limit, own(bound.classes, name) ?? own(standardLimits.classes, name)) ? [["limits", "classes", name]] : [])),
    ...Object.entries(limits.routes).flatMap(([name, { perMinute }]) => (perMinute > (own(bound.routes, name)?.perMinute ?? newRoute) ? [["limits", "routes", name]] : [])),
    ...(limits.accountPerDay > bound.accountPerDay ? [["limits", "accountPerDay"]] : []),
    ...chargesIn(document).flatMap((charged) => {
      const same = sameIn(charges, charged);
      const fits = same === undefined ? !charged.writes || !isForReads(charges, charged.charge.class) : same.some((other) => costsAtLeast(charged, other));
      return fits ? [] : [charged.at];
    }),
  ];
};
