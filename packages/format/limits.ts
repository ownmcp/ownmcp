import { changingIn, normalizeOrigin, type RecipeDocument } from "./document.ts";
import { decoded, servedIn } from "./route.ts";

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

const slot = "\0";

const slotted = (path: string) => path.replaceAll(/\{[^{}]*\}/gu, slot).split("/");

const spelledIn = (path: string) => slotted(path).map((segment) => decoded(segment) ?? segment);

const plain = (segments: ReadonlyArray<string>): Segments => segments.map((segment) => segment.toLowerCase()).filter((segment) => segment !== "").map((segment) => (segment.includes(slot) ? undefined : segment));

const readingsOf = (path: string): ReadonlyArray<Segments> => [plain(slotted(path).map((segment) => decoded(segment) ?? segment)), plain(slotted(path).flatMap(servedIn))];

const holdsSlash = (path: string) => slotted(path).some((segment) => servedIn(segment).length > 1);

export type ChangingRequest = readonly [kind: string, origin: string, path: string];

type Segments = ReadonlyArray<string | undefined>;

const areOfOneSite = ([, one]: ChangingRequest, [, other]: ChangingRequest) => (normalizeOrigin(one) ?? one) === (normalizeOrigin(other) ?? other);

const meets = (one: ChangingRequest, other: ChangingRequest) =>
  areOfOneSite(one, other) && readingsOf(one[2]).some((segments) => readingsOf(other[2]).some((others) => segments.length === others.length && segments.every((segment, index) => segment === undefined || others[index] === undefined || segment === others[index])));

const spans = ([first, ...rest]: Segments, others: Segments): boolean => {
  if (others.length === 0) return false;
  const counts = first === undefined ? others.map((_, index) => index + 1) : others[0] === undefined || others[0] === first ? [1] : [];
  return counts.some((count) => (rest.length === 0 ? count === others.length : spans(rest, others.slice(count))));
};

const canSpan = (one: ChangingRequest, other: ChangingRequest) => one[0] === other[0] && areOfOneSite(one, other) && readingsOf(one[2]).some((segments) => readingsOf(other[2]).some((others) => segments.length > 0 && spans(segments, others)));

const opens = ([kind]: ChangingRequest) => kind === "GET" || kind === "page";

const reaches = (one: ChangingRequest, other: ChangingRequest) => (one[0] === other[0] || (opens(other) && (opens(one) || one[0] === "press"))) && meets(one, other);

const isSameAddress = (one: ChangingRequest, other: ChangingRequest) => one[0] === other[0] && areOfOneSite(one, other) && JSON.stringify(spelledIn(one[2])) === JSON.stringify(spelledIn(other[2]));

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

const nameOf = ({ at }: Charged) => at.join("/");

const isSamePrice = (one: Charged, other: Charged) =>
  one.writes === other.writes && one.charge.route === other.charge.route && one.charge.weight === other.charge.weight && classesOf(one).toSorted().join() === classesOf(other).toSorted().join();

export type Shared = { readonly [name: string]: string };

const isKnown = (charged: Charged, released: ReadonlyArray<Charged>, shared: Shared) =>
  released.some((other) => isSameRequest(charged, other) || (own(shared, nameOf(charged)) === nameOf(other) && isSameAddress(charged.address, other.address) && isSamePrice(charged, other)));

export const sharedWith = (document: RecipeDocument, released: RecipeDocument): Shared => {
  const known = chargesIn(released);
  return Object.fromEntries(
    chargesIn(document).flatMap((charged) => {
      const same = known.find((other) => isSameRequest(charged, other) && isSamePrice(charged, other));
      return same === undefined ? [] : [[nameOf(charged), nameOf(same)]];
    }),
  );
};

export const changingChecks = (document: RecipeDocument, released?: RecipeDocument, shared: Shared = {}): ReadonlyArray<string> => {
  const known = released === undefined ? [] : checksIn(released);
  return [...new Set(checksIn(document).flatMap((check) => (isKnown(check, known, shared) ? [] : [originOf(check)])))];
};

export const changingRequests = (document: RecipeDocument, tool: RecipeDocument["tools"][string]): ReadonlyArray<ChangingRequest> => {
  const names = changingIn(document, tool);
  return chargesIn(document).flatMap(({ at: [, id = ""], address }) => (names.includes(id) ? [address] : []));
};

export const canMeet = (one: ChangingRequest, other: ChangingRequest) => one[0] === other[0] && meets(one, other);

export const slashlessBeside = (document: RecipeDocument, released: RecipeDocument, shared: Shared): ReadonlyArray<string> => {
  const known = chargesIn(released);
  return chargesIn(document).filter((charged) => !isKnown(charged, known, shared)).map(nameOf);
};

export const spansIn = (document: RecipeDocument, name: string, asked: ReadonlyArray<ChangingRequest>) =>
  chargesIn(document).some((charged) => nameOf(charged) === name && asked.some((request) => canSpan(charged.address, request) && !canMeet(charged.address, request)));

export type Above = { readonly at: ReadonlyArray<string>; readonly why: "more" | "changes" | "writes" | "check" | "slash" };

const more = (...at: ReadonlyArray<string>): Above => ({ at, why: "more" });

const isForReads = (released: ReadonlyArray<Charged>, { classes }: Limits, name: string) => {
  const users = released.filter(({ charge }) => charge.class === name);
  const limit = own(classes, name);
  if (name === "change" && limit !== undefined && !isLooser(limit, standardLimits.classes["change"])) return false;
  return users.length === 0 ? name === "read" : users.every(({ writes }) => !writes);
};

export const limitsAbove = (document: RecipeDocument, released?: RecipeDocument, shared: Shared = {}): ReadonlyArray<Above> => {
  const { limits } = document;
  const bound = released?.limits ?? standardLimits;
  const charges = released === undefined ? [] : chargesIn(released);
  const checks = changingChecks(document, released, shared);
  const above = (charged: Charged): Above["why"] | undefined => {
    const isForChanges = classesOf(charged).some((name) => !isForReads(charges, limits, name));
    if (checks.includes(originOf(charged)) && !isForChanges) return "check";
    const equal = charges.filter((other) => isSameRequest(charged, other));
    if (equal.length > 0) {
      const paid = equal.filter((bound) => covers(charged, bound) && charged.charge.route === bound.charge.route);
      if (paid.length === 0) return "more";
      return charged.writes || paid.some(({ writes }) => !writes) ? undefined : "writes";
    }
    if (isKnown(charged, charges, shared)) return undefined;
    if (charges.length > 0 && holdsSlash(charged.address[2])) return "slash";
    if (charged.mayChange && !isForChanges) return "changes";
    const reached = charges.filter(({ address }) => reaches(charged.address, address));
    if (!charged.mayChange && reached.some(({ writes }) => writes)) return "writes";
    const same = charged.mayChange ? [] : reached.filter(({ address }) => isSameAddress(charged.address, address));
    const priced = same.length > 0 ? same : reached;
    return priced.length === 0 || (priced.every((bound) => covers(charged, bound)) && slowestOf(priced, bound.routes).includes(charged.charge.route)) ? undefined : "more";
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
