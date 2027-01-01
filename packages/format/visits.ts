import { Clock, Effect, Option, Result } from "effect";
import type { NotReadReason, PageRead } from "./page.ts";
import type { Seen } from "./visit.ts";

export const visitBounds = { pages: 6, lastStartMs: 40_000, endMs: 55_000 } as const;

export const pagesOfCall = (pages: ReadonlyArray<string>) => ({ loaded: pages.slice(0, visitBounds.pages), left: pages.slice(visitBounds.pages) });

export type Visited = { readonly read: PageRead } | { readonly notRead: Extract<NotReadReason, "not_on_page" | "page_changed"> };

export interface Loaded {
  readonly read: PageRead;
  readonly readAt: number;
  readonly end: number;
}

export interface Visits<E> {
  readonly loaded: ReadonlyMap<string, Loaded>;
  readonly notRead: ReadonlyMap<string, NotReadReason>;
  readonly failure?: E;
}

export type Loss = "page" | "call" | undefined;

export const visitPages = <E, R>(pages: ReadonlyArray<string>, begun: number, lossOf: (failure: E) => Loss, visit: (page: string, notAfter: number) => Effect.Effect<Visited, E, R>): Effect.Effect<Visits<E>, E, R> =>
  Effect.gen(function* () {
    const notAfter = begun + visitBounds.endMs;
    const loaded = new Map<string, Loaded>();
    const notRead = new Map<string, NotReadReason>();
    let failure: E | undefined;
    let over = false;
    for (const page of pages) {
      const readAt = yield* Clock.currentTimeMillis;
      if (over || readAt - begun > visitBounds.lastStartMs) {
        notRead.set(page, "time");
        continue;
      }
      const done = yield* Effect.result(Effect.timeoutOption(visit(page, notAfter), notAfter - readAt));
      if (Result.isFailure(done)) {
        const loss = lossOf(done.failure);
        if (loss === undefined) return yield* Effect.fail(done.failure);
        failure ??= done.failure;
        over = loss === "call";
        notRead.set(page, "time");
        continue;
      }
      if (Option.isNone(done.success)) {
        over = true;
        notRead.set(page, "time");
        continue;
      }
      const visited = done.success.value;
      if ("read" in visited) loaded.set(page, { read: visited.read, readAt, end: yield* Clock.currentTimeMillis });
      else notRead.set(page, visited.notRead);
    }
    return { loaded, notRead, ...(failure === undefined ? {} : { failure }) };
  });

export const seenIn = <E>({ loaded, notRead, failure }: Visits<E>, stored: ReadonlyMap<string, Pick<Loaded, "read" | "readAt">>, now: number): Result.Result<ReadonlyMap<string, Seen>, E> => {
  const answered = loaded.size + stored.size > 0 || [...notRead.values()].some((reason) => reason === "not_on_page" || reason === "page_changed");
  if (failure !== undefined && !answered) return Result.fail(failure);
  return Result.succeed(
    new Map<string, Seen>([
      ...[...notRead].map(([page, reason]) => [page, { notRead: reason }] as const),
      ...[...stored, ...loaded].map(([page, { read, readAt }]) => [page, { read, ageSeconds: Math.max(0, Math.floor((now - readAt) / 1_000)) }] as const),
    ]),
  );
};
