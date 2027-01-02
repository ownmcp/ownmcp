import { Clock, Effect, Option, Result } from "effect";
import type { NotReadReason, PageRead } from "./page.ts";
import type { Seen } from "./visit.ts";

export const visitBounds = { pages: 6, lastStartMs: 45_000, readerMs: 53_000, endMs: 55_000 } as const;

export const pagesOfCall = (pages: ReadonlyArray<string>) => ({ loaded: pages.slice(0, visitBounds.pages), left: pages.slice(visitBounds.pages) });

export type Visited<E = never> = { readonly read: PageRead } | { readonly notRead: Extract<NotReadReason, "not_on_page" | "page_changed" | "time">; readonly failure?: E };

export interface Loaded {
  readonly read: PageRead;
  readonly readAt: number;
  readonly end: number;
}

export interface Visits<E> {
  readonly loaded: ReadonlyMap<string, Loaded>;
  readonly notRead: ReadonlyMap<string, NotReadReason>;
  readonly answered: boolean;
  readonly failure?: E;
}

export type Loss = "page" | "call" | undefined;

export const visitPages = <E, R>(pages: ReadonlyArray<string>, begun: number, lossOf: (failure: E) => Loss, visit: (page: string, notAfter: number) => Effect.Effect<Visited<E>, E, R>, whole?: string): Effect.Effect<Visits<E>, E, R> =>
  Effect.gen(function* () {
    const notAfter = begun + visitBounds.endMs;
    const loaded = new Map<string, Loaded>();
    const notRead = new Map<string, NotReadReason>();
    let failure: E | undefined;
    let missing: E | undefined;
    let over = false;
    let answered = false;
    for (const page of pages) {
      const readAt = yield* Clock.currentTimeMillis;
      if (over || readAt - begun > visitBounds.lastStartMs) {
        notRead.set(page, "time");
        continue;
      }
      const done = yield* Effect.result(Effect.timeoutOption(visit(page, begun + visitBounds.readerMs), notAfter - readAt));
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
      if ("read" in visited) {
        answered = true;
        loaded.set(page, { read: visited.read, readAt, end: yield* Clock.currentTimeMillis });
        continue;
      }
      if (visited.failure === undefined) answered = true;
      else if (page === whole && visited.notRead === "not_on_page") return yield* Effect.fail(visited.failure);
      if (visited.notRead === "not_on_page") missing ??= visited.failure;
      else failure ??= visited.failure;
      notRead.set(page, visited.notRead);
    }
    const first = failure ?? ([...notRead.values()].every((reason) => reason === "not_on_page") ? missing : undefined);
    return { loaded, notRead, answered, ...(first === undefined ? {} : { failure: first }) };
  });

export const seenIn = <E>({ loaded, notRead, answered, failure }: Visits<E>, stored: ReadonlyMap<string, Pick<Loaded, "read" | "readAt">>, now: number): Result.Result<ReadonlyMap<string, Seen>, E> => {
  if (failure !== undefined && !answered && stored.size === 0) return Result.fail(failure);
  return Result.succeed(
    new Map<string, Seen>([
      ...[...notRead].map(([page, reason]) => [page, { notRead: reason }] as const),
      ...[...stored, ...loaded].map(([page, { read, readAt }]) => [page, { read, ageSeconds: Math.max(0, Math.floor((now - readAt) / 1_000)) }] as const),
    ]),
  );
};
