import type { ToolResultError } from "@ownmcp.dev/contracts/errors";
import type { Seen } from "@ownmcp.dev/format/visit";
import { type Loaded, type Loss, pagesOfCall, seenIn, type Visited, visitPages } from "@ownmcp.dev/format/visits";
import { Clock, Effect, Result, type Schema } from "effect";
import { type DecodeFailure, type ExecutorFailure, openPages, type PageVisit, type PageVisited, type Role, type SessionExecutor, type VisitRefused } from "./executor.ts";
import type { PageMark, StoredPage, StoredPageRule } from "./page-store.ts";

type Json = Schema.Json;

type Failure = ExecutorFailure | DecodeFailure | VisitRefused;

export interface PagesRead {
  readonly asked: (input: Json) => { readonly pages: ReadonlyArray<string>; readonly subject: Json };
  readonly head?: Role<Json, Json>;
  readonly whole?: string;
  readonly rules: (input: Json, subject: Json) => ReadonlyArray<StoredPageRule>;
  readonly visit: (page: string, input: Json, subject: Json) => PageVisit;
  readonly decode: (seen: PageVisited, visit: PageVisit) => Effect.Effect<Visited<DecodeFailure>, DecodeFailure>;
  readonly answer: (input: Json, subject: Json, seen: ReadonlyMap<string, Seen>) => Result.Result<Json, ToolResultError>;
}

export interface Stock {
  readonly stored: ReadonlyMap<string, StoredPage>;
  readonly rules: ReadonlyMap<string, { readonly rule: StoredPageRule; readonly mark: PageMark }>;
}

export interface PagesSeen {
  readonly loaded: ReadonlyMap<string, Loaded>;
  readonly seen: ReadonlyMap<string, Seen>;
}

const lossOf = (failure: Failure): Loss => (failure._tag === "ReplyLost" ? "page" : failure._tag === "SessionUnavailable" ? "call" : undefined);

const none = { loaded: new Map<string, Loaded>(), notRead: new Map<string, never>(), answered: false };

export const missingPages = (asked: ReadonlyArray<string>, stored: Stock["stored"]) => pagesOfCall(asked.filter((page) => !stored.has(page)));

export const storedPages = (stored: Stock["stored"], now: number): PagesSeen["seen"] => Result.getOrThrow(seenIn<never>(none, stored, now));

export const seenPages = (read: PagesRead, input: Json, begun: number, pages: ReadonlyArray<string>, subject: Json, stored: Stock["stored"]): Effect.Effect<PagesSeen, Failure, SessionExecutor> =>
  Effect.gen(function* () {
    const visits = new Map(pages.map((page) => [page, read.visit(page, input, subject)] as const));
    const [first] = visits.values();
    const walked =
      first === undefined
        ? none
        : yield* openPages(first, begun, (open) =>
            visitPages(
              pages,
              begun,
              lossOf,
              (page, notAfter) => {
                const visit = visits.get(page) ?? first;
                return Effect.flatMap(open({ ...visit, notAfter }), (seen) => read.decode(seen, visit));
              },
              read.whole,
            ),
          ).pipe(Effect.catchTag("ReplyLost", (failure) => Effect.succeed({ ...none, notRead: new Map(pages.map((page) => [page, "time"] as const)), failure })));
    const seen = seenIn(walked, stored, yield* Clock.currentTimeMillis);
    return Result.isFailure(seen) ? yield* Effect.fail(seen.failure) : { loaded: walked.loaded, seen: seen.success };
  });
