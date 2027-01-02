import { Result } from "effect";
import { normalizeOrigin, type RecipeDocument } from "./document.ts";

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
  ...Object.entries(operations).map(([id, { method, origin, path, effect, ...charge }]) => ({ at: ["operations", id], address: [method, origin, path] as const, writes: effect === "write", mayChange: method !== "GET" || effect === "write", request: JSON.stringify(charge.request), charge })),
  ...Object.entries(pages).map(([id, { origin, path, ...charge }]) => ({ at: ["pages", id], address: ["page", origin, path] as const, writes: false, mayChange: false, request: undefined, charge })),
  ...Object.entries(presses).map(([id, { origin, path, effect, ...charge }]) => ({ at: ["presses", id], address: ["press", origin, path] as const, writes: effect === "write", mayChange: true, request: JSON.stringify([charge.request, charge.open, charge.form, charge.submit]), charge })),
];

type Charged = ReturnType<typeof chargesIn>[number];

const segmentsOf = (path: string) => path.split("/").map((segment) => (segment.includes("{") ? undefined : Result.getOrElse(Result.try(() => decodeURIComponent(segment)), () => segment)));

const meets = ([kind, origin, path]: Charged["address"], [otherKind, otherOrigin, otherPath]: Charged["address"]) => {
  const [segments, others] = [segmentsOf(path), segmentsOf(otherPath)];
  const isSameOrigin = (normalizeOrigin(origin) ?? origin) === (normalizeOrigin(otherOrigin) ?? otherOrigin);
  return kind === otherKind && isSameOrigin && segments.length === others.length && segments.every((segment, index) => segment === undefined || others[index] === undefined || segment === others[index]);
};

const boundsOf = (released: ReadonlyArray<Charged>, charged: Charged) => {
  const there = released.filter(({ address }) => meets(address, charged.address));
  if (!charged.mayChange) return there;
  const equal = there.filter(({ request }) => request === charged.request);
  return equal.length > 0 ? equal : there.filter(({ writes }) => writes);
};

const costsAtLeast = ({ charge }: Charged, { charge: bound }: Charged) =>
  charge.class === bound.class && charge.route === bound.route && charge.weight >= bound.weight && (bound.furtherClasses ?? []).every((name) => charge.furtherClasses?.includes(name) === true);

export type Above = { readonly at: ReadonlyArray<string>; readonly why: "more" | "changes" };

const more = (...at: ReadonlyArray<string>): Above => ({ at, why: "more" });

const changing = (at: ReadonlyArray<string>): Above => ({ at, why: "changes" });

const isForReads = (released: ReadonlyArray<Charged>, name: string) => {
  const users = released.filter(({ charge }) => charge.class === name);
  return users.length === 0 ? name === "read" : users.every(({ writes }) => !writes);
};

export const limitsAbove = (document: RecipeDocument, released?: RecipeDocument): ReadonlyArray<Above> => {
  const { limits } = document;
  const bound = released?.limits ?? standardLimits;
  const charges = released === undefined ? [] : chargesIn(released);
  return [
    ...Object.entries(limits.classes).flatMap(([name, limit]) => (isLooser(limit, own(bound.classes, name) ?? own(standardLimits.classes, name)) ? [more("limits", "classes", name)] : [])),
    ...Object.entries(limits.routes).flatMap(([name, { perMinute }]) => (perMinute > (own(bound.routes, name)?.perMinute ?? newRoute) ? [more("limits", "routes", name)] : [])),
    ...(limits.accountPerDay > bound.accountPerDay ? [more("limits", "accountPerDay")] : []),
    ...chargesIn(document).flatMap((charged) => {
      const held = boundsOf(charges, charged);
      if (held.length > 0) return held.some((other) => costsAtLeast(charged, other)) ? [] : [more(...charged.at)];
      return charged.mayChange && isForReads(charges, charged.charge.class) ? [changing(charged.at)] : [];
    }),
  ];
};
