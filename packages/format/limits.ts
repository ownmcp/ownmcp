import { Result } from "effect";
import { changingIn, normalizeOrigin, type RecipeDocument } from "./document.ts";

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

const decoded = (text: string) => Result.getOrElse(Result.try(() => decodeURIComponent(text)), () => text);

const spelledIn = (path: string) => path.replace(/\/$/u, "").split("/").map((segment) => (segment.includes("{") ? undefined : decoded(segment)));

const slot = "\0";

const servedIn = (path: string) =>
  path
    .replaceAll(/\{[^{}]*\}/gu, slot)
    .split("/")
    .flatMap((segment) => decoded(segment).split(/[\\/]/u))
    .map((segment) => segment.replace(/;.*$/su, "").toLowerCase())
    .filter((segment) => segment !== "")
    .map((segment) => (segment.includes(slot) ? undefined : segment));

export type ChangingRequest = readonly [kind: string, origin: string, path: string];

type Segments = ReadonlyArray<string | undefined>;

const fits = ([, origin, path]: ChangingRequest, [, otherOrigin, otherPath]: ChangingRequest, segmentsIn: (path: string) => Segments, areAlike: (segment: string | undefined, other: string | undefined) => boolean) => {
  const [segments, others] = [segmentsIn(path), segmentsIn(otherPath)];
  return (normalizeOrigin(origin) ?? origin) === (normalizeOrigin(otherOrigin) ?? otherOrigin) && segments.length === others.length && segments.every((segment, index) => areAlike(segment, others[index]));
};

const meets = (one: ChangingRequest, other: ChangingRequest) => fits(one, other, servedIn, (segment, met) => segment === undefined || met === undefined || segment === met);

const opens = ([kind]: ChangingRequest) => kind === "GET" || kind === "page";

const reaches = (one: ChangingRequest, other: ChangingRequest) => (one[0] === other[0] || (opens(other) && (opens(one) || one[0] === "press"))) && meets(one, other);

const isSameAddress = (one: ChangingRequest, other: ChangingRequest) => one[0] === other[0] && fits(one, other, spelledIn, (segment, met) => segment === met);

const isSameRequest = (one: Charged, other: Charged) => one.request === other.request && isSameAddress(one.address, other.address);

const classesOf = ({ charge }: Charged) => [charge.class, ...(charge.furtherClasses ?? [])];

const covers = (charged: Charged, bound: Charged) => charged.charge.weight >= bound.charge.weight && classesOf(bound).every((name) => classesOf(charged).includes(name));

const slowestOf = (held: ReadonlyArray<Charged>, routes: Limits["routes"]) => {
  const paceOf = ({ charge }: Charged) => own(routes, charge.route)?.perMinute ?? newRoute;
  const slowest = Math.min(...held.map(paceOf));
  return held.filter((bound) => paceOf(bound) === slowest).map(({ charge }) => charge.route);
};

const probesIn = ({ auth }: RecipeDocument) => [auth.probe, ...Object.values(auth.origins ?? {}).map(({ probe }) => probe)];

const checksIn = (document: RecipeDocument) => chargesIn(document).filter(({ at: [kind, id = ""], mayChange }) => kind === "operations" && mayChange && probesIn(document).includes(id));

const originOf = ({ address: [, origin] }: Charged) => normalizeOrigin(origin) ?? origin;

export const changingChecks = (document: RecipeDocument, released?: RecipeDocument): ReadonlyArray<string> => {
  const known = released === undefined ? [] : checksIn(released);
  return [...new Set(checksIn(document).flatMap((check) => (known.some((other) => isSameRequest(check, other)) ? [] : [originOf(check)])))];
};

export const changingRequests = (document: RecipeDocument, tool: RecipeDocument["tools"][string]): ReadonlyArray<ChangingRequest> => {
  const names = changingIn(document, tool);
  return chargesIn(document).flatMap(({ at: [, id = ""], address }) => (names.includes(id) ? [address] : []));
};

export const canMeet = (one: ChangingRequest, other: ChangingRequest) => one[0] === other[0] && meets(one, other);

export type Above = { readonly at: ReadonlyArray<string>; readonly why: "more" | "changes" | "writes" | "check" };

const more = (...at: ReadonlyArray<string>): Above => ({ at, why: "more" });

const isForReads = (released: ReadonlyArray<Charged>, { classes }: Limits, name: string) => {
  const users = released.filter(({ charge }) => charge.class === name);
  const limit = own(classes, name);
  if (name === "change" && limit !== undefined && !isLooser(limit, standardLimits.classes["change"])) return false;
  return users.length === 0 ? name === "read" : users.every(({ writes }) => !writes);
};

const sameIn = (charges: ReadonlyArray<Charged>, charged: Charged) => charges.filter((other) => isSameRequest(charged, other));

const reachedIn = (charges: ReadonlyArray<Charged>, charged: Charged) => charges.filter(({ address }) => reaches(charged.address, address));

const isCostlier = (one: Charged, other: Charged) => one.charge.weight - other.charge.weight || classesOf(one).length - classesOf(other).length;

export type ChargedPart = "operations" | "pages" | "presses";

export type Charge = Pick<RecipeDocument["operations"][string], "class" | "furtherClasses" | "weight" | "route">;

export const chargeFor = (document: RecipeDocument, part: ChargedPart, id: string, released?: RecipeDocument): Charge | undefined => {
  const charged = chargesIn(document).find(({ at }) => at[0] === part && at[1] === id);
  if (charged === undefined) return undefined;
  const charges = released === undefined ? [] : chargesIn(released);
  const same = sameIn(charges, charged).toSorted(isCostlier).slice(-1);
  const held = same.length > 0 ? same : reachedIn(charges, charged);
  const names = [...new Set(held.flatMap(classesOf))];
  const isChange = (charged.mayChange && same.length === 0) || changingChecks(document, released).includes(originOf(charged));
  const [first = "read", ...further] = isChange && names.every((name) => isForReads(charges, document.limits, name)) ? new Set(["change", ...names]) : names;
  const [second, ...others] = further;
  return {
    class: first,
    ...(second === undefined ? {} : { furtherClasses: [second, ...others] }),
    weight: Math.max(1, ...held.map(({ charge }) => charge.weight)),
    route: slowestOf(held, released?.limits.routes ?? {})[0] ?? "api",
  };
};

export const limitsAbove = (document: RecipeDocument, released?: RecipeDocument): ReadonlyArray<Above> => {
  const { limits } = document;
  const bound = released?.limits ?? standardLimits;
  const charges = released === undefined ? [] : chargesIn(released);
  const checks = changingChecks(document, released);
  const above = (charged: Charged): Above["why"] | undefined => {
    const isForChanges = classesOf(charged).some((name) => !isForReads(charges, limits, name));
    if (checks.includes(originOf(charged)) && !isForChanges) return "check";
    const equal = sameIn(charges, charged);
    if (equal.length > 0) {
      const paid = equal.filter((bound) => covers(charged, bound) && charged.charge.route === bound.charge.route);
      if (paid.length === 0) return "more";
      return charged.writes || paid.some(({ writes }) => !writes) ? undefined : "writes";
    }
    if (charged.mayChange && !isForChanges) return "changes";
    const reached = reachedIn(charges, charged);
    if (!charged.mayChange && reached.some(({ writes }) => writes)) return "writes";
    return reached.length === 0 || (reached.every((bound) => covers(charged, bound)) && slowestOf(reached, bound.routes).includes(charged.charge.route)) ? undefined : "more";
  };
  return [
    ...Object.entries(limits.classes).flatMap(([name, limit]) => (isLooser(limit, own(bound.classes, name) ?? own(standardLimits.classes, name)) ? [more("limits", "classes", name)] : [])),
    ...Object.entries(limits.routes).flatMap(([name, { perMinute }]) => (perMinute > (own(bound.routes, name)?.perMinute ?? newRoute) ? [more("limits", "routes", name)] : [])),
    ...(limits.accountPerDay > bound.accountPerDay ? [more("limits", "accountPerDay")] : []),
    ...chargesIn(document).flatMap((charged): ReadonlyArray<Above> => {
      const why = above(charged);
      return why === undefined ? [] : [{ at: charged.at, why }];
    }),
  ];
};
