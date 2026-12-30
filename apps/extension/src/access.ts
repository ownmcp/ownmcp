import { Effect, type Scope } from "effect";
import type { Browser } from "./browser.ts";

const everyPath = "/*";

const wildcard = "*";

export const originOf = (address: string | undefined) => {
  const url = address === undefined ? null : URL.parse(address);
  return url?.protocol === "https:" && !url.hostname.includes(wildcard) ? url.origin : undefined;
};

export const patternOf = (origin: string) => `${origin}${everyPath}`;

const originIn = (pattern: string) => {
  const origin = pattern.endsWith(everyPath) ? pattern.slice(0, -everyPath.length) : undefined;
  return origin !== undefined && originOf(origin) === origin ? origin : undefined;
};

const originsIn = (patterns: ReadonlyArray<string>) => new Set(patterns.flatMap((pattern) => originIn(pattern) ?? []));

export type Released = { readonly origins: ReadonlySet<string>; readonly wide: boolean };

export const released = async (browser: Browser): Promise<Released> => {
  const { origins: patterns = [] } = await browser.permissions.getAll();
  const origins = originsIn(patterns);
  return { origins, wide: patterns.some((pattern) => pattern.includes(`//${wildcard}`)) };
};

export type Access = {
  readonly read: Effect.Effect<Released>;
  readonly onChange: (tell: (now: Released) => void) => Effect.Effect<void, never, Scope.Scope>;
  readonly onLost: (origin: string, tell: () => void) => Effect.Effect<void, never, Scope.Scope>;
};

const kept = <A>(all: Set<A>, one: A) =>
  Effect.acquireRelease(
    Effect.sync(() => void all.add(one)),
    () => Effect.sync(() => all.delete(one)),
  );

export const openAccess = (browser: Browser, run: (effect: Effect.Effect<void>) => void): Access => {
  const changes = new Set<(now: Released) => void>();
  const losses = new Set<{ readonly origin: string; readonly tell: () => void }>();
  const read = Effect.promise(() => released(browser));
  const lose = (isLost: (origin: string) => boolean) => {
    for (const { origin, tell } of [...losses]) if (isLost(origin)) tell();
  };
  const readAgain = Effect.map(read, (now) => {
    lose((origin) => !now.origins.has(origin));
    for (const tell of [...changes]) tell(now);
  });
  browser.permissions.onAdded.addListener(() => run(readAgain));
  browser.permissions.onRemoved.addListener(({ origins = [] }) => {
    const named = originsIn(origins);
    lose((origin) => named.has(origin));
    run(readAgain);
  });
  return { read, onChange: (tell) => kept(changes, tell), onLost: (origin, tell) => kept(losses, { origin, tell }) };
};
