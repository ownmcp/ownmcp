import type { Cooldown } from "@ownmcp.dev/core/executor";
import { addressErrorOf, type RecipeDocument } from "@ownmcp.dev/format/document";
import { Clock, Duration, Effect, Latch } from "effect";
import type { SignInRefusal, SignInReport, WindowEnd } from "./dispatch.ts";

export type CheckAnswer = SignInReport | { readonly _tag: "Unanswered" | "Unopened" } | { readonly _tag: "Silent"; readonly probed: boolean };

export type Verdict = { readonly _tag: "SignedIn" | "ChromeSilent" } | { readonly _tag: "AsksNoMore"; readonly refusal?: SignInRefusal | undefined };

export const windowEndOf: { readonly [V in Exclude<Verdict["_tag"], "AsksNoMore">]: WindowEnd } = { SignedIn: "engineClosed", ChromeSilent: "chromeSilent" };

type Page = { readonly address: string; readonly since: number; readonly unmoved: boolean; readonly away: boolean; asked: number };

const askedAfter = [1, 15, 60].map((seconds) => Duration.toMillis(Duration.seconds(seconds)));

const betweenChecks = Duration.toMillis(Duration.seconds(5));

const mostChecks = 10;

const mostUnopened = 2;

const mostSilent = 10;

const isFailed = ({ _tag }: CheckAnswer) => _tag === "Unopened" || _tag === "Unanswered" || _tag === "Silent";

const isShown = (address: string) => /^https?:/u.test(address);

export const signInArrivals = (document: RecipeDocument, origin: string) => {
  const start = `${origin}/`;
  const pages = new Map<string, Page>();
  const changed = Latch.makeUnsafe();
  let wasElsewhere = false;

  const isElsewhere = (address: string) => isShown(address) && address !== start;

  const dueOf = ({ since, asked }: Page) => since + (askedAfter[asked] ?? Number.POSITIVE_INFINITY);

  const isArrival = ({ address, unmoved, asked }: Page) => {
    const url = unmoved || asked >= askedAfter.length ? null : URL.parse(address);
    return url !== null && url.origin === origin && addressErrorOf(document, url) === undefined;
  };

  const shows = (page: string, address: string) =>
    Effect.map(Clock.currentTimeMillis, (since) => {
      const former = pages.get(page);
      if (former?.address === address) return;
      const away = former?.away === true || isElsewhere(address);
      wasElsewhere ||= away;
      pages.set(page, { address, since, unmoved: address === start && !wasElsewhere, away, asked: 0 });
      changed.openUnsafe();
    });

  const gone = (page: string) =>
    Effect.map(Clock.currentTimeMillis, (since) => {
      const left = pages.get(page);
      pages.delete(page);
      if (left?.away === true) for (const [id, held] of pages) pages.set(id, { ...held, since, unmoved: false, asked: 0 });
      changed.openUnsafe();
    });

  const asked = (check: Effect.Effect<CheckAnswer>): Effect.Effect<Verdict> =>
    Effect.gen(function* () {
      let [checks, unopened, silent, free] = [0, 0, 0, 0];
      while (checks < mostChecks && unopened < mostUnopened && silent < mostSilent) {
        const now = yield* Clock.currentTimeMillis;
        changed.closeUnsafe();
        const arrivals = [...pages.values()].filter(isArrival);
        const due = Math.max(free, Math.min(...arrivals.map(dueOf)));
        if (due > now) {
          yield* arrivals.length === 0 ? changed.await : Effect.timeoutOption(changed.await, Duration.millis(due - now));
          continue;
        }
        const rested = arrivals.filter((page) => dueOf(page) <= now);
        const answer = yield* check;
        if (answer._tag !== "Silent" || answer.probed) checks += 1;
        free = (yield* Clock.currentTimeMillis) + betweenChecks;
        if (answer._tag === "Subject") return { _tag: "SignedIn" };
        if (answer._tag === "Denied" || answer._tag === "Throttled") return { _tag: "AsksNoMore", refusal: answer };
        if (!isFailed(answer)) for (const page of rested) page.asked += 1;
        unopened = answer._tag === "Unopened" ? unopened + 1 : 0;
        silent = answer._tag === "Silent" ? silent + 1 : 0;
      }
      return { _tag: silent === mostSilent ? "ChromeSilent" : "AsksNoMore" };
    });

  const verdict = (check: Effect.Effect<CheckAnswer>, pause?: Effect.Effect<Cooldown>) => {
    if (pause === undefined) return asked(check);
    const paused = Effect.map(pause, ({ until, untilOrigin }): Verdict => ({ _tag: "AsksNoMore", refusal: { _tag: "Throttled", until, untilOrigin } }));
    return Effect.raceFirst(asked(check), paused);
  };

  return { shows, gone, verdict };
};

export type SignInArrivals = ReturnType<typeof signInArrivals>;
