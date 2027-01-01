import type { NotReadReason } from "@ownmcp.dev/format/page";
import { Effect, Result } from "effect";
import { LimitReached } from "./journal.ts";

type Pages = readonly [string, ...ReadonlyArray<string>];

export interface AdmittedPages<A> {
  readonly pages: ReadonlyArray<string>;
  readonly notRead: ReadonlyMap<string, NotReadReason>;
  readonly admitted?: A;
  readonly refusal?: LimitReached;
}

const isPages = (pages: ReadonlyArray<string>): pages is Pages => pages.length > 0;

export const admittedPages = <A, E, R>(wanted: ReadonlyArray<string>, admit: (pages: Pages) => Effect.Effect<A, E | LimitReached, R>): Effect.Effect<AdmittedPages<A>, Exclude<E, LimitReached>, R> =>
  Effect.gen(function* () {
    const notRead = new Map<string, NotReadReason>();
    let refusal: LimitReached | undefined;
    for (let pages = wanted; isPages(pages); pages = pages.slice(0, -1)) {
      const tried = yield* Effect.result(admit(pages));
      if (Result.isSuccess(tried)) return { pages, notRead, admitted: tried.success };
      const { failure } = tried;
      if (!(failure instanceof LimitReached)) return yield* Effect.fail(failure as Exclude<E, LimitReached>);
      refusal = failure;
      for (const last of pages.slice(-1)) notRead.set(last, failure.key === "route" ? "minute_limit" : "daily_limit");
    }
    return { pages: [], notRead, ...(refusal === undefined ? {} : { refusal }) };
  });
