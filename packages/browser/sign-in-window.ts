import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { Deferred, Duration, Effect, PubSub, type Redacted, type Scope } from "effect";
import { browserOf } from "./cdp.ts";
import { SetupFailed } from "./errors.ts";
import { Paused, patternsOf, type SignInPage, Unread } from "./paused.ts";
import { type Layout, type ProcessTable, reasonOf, removed, signInLayout, signInLayouts } from "./profile.ts";
import { processTable } from "./processes.ts";
import { type Answer, SignInEnded, signInRules } from "./sign-in-rules.ts";
import { type Generation, generation, type Options } from "./supervisor.ts";

export type { SignInPage };

export { SignInEnded };

export type SignInOptions<E> = Pick<Options<E>, "executable" | "admission" | "firstAnswer" | "steps"> & {
  readonly page: SignInPage;
  readonly instrument?: (chrome: Generation) => Effect.Effect<Generation, never, Scope.Scope>;
};

const firstAddressWithin = Duration.seconds(15);

const pagesAskedEvery = Duration.millis(500);

const lastWordWithin = Duration.seconds(5);

const withoutPreloading = JSON.stringify({ net: { network_prediction_options: 2 } });

const lastPage = {
  responseCode: 200,
  responseHeaders: [{ name: "content-type", value: "text/html; charset=utf-8" }],
  body: Buffer.from(`<!doctype html><html lang="en"><title>OwnMCP</title><p>You can close this window.</p></html>`).toString("base64"),
} as const;

const prepared = (layout: Layout) =>
  Effect.try({
    try: () => {
      const profile = path.join(layout.profile, "Default");
      mkdirSync(profile, { recursive: true });
      writeFileSync(path.join(profile, "Preferences"), withoutPreloading);
    },
    catch: (cause) => new SetupFailed({ setup: "the folder of the sign-in window", detail: reasonOf(cause) }),
  });

const addressFrom = (chrome: Generation, page: SignInPage) =>
  Effect.gen(function* () {
    const browser = browserOf(chrome);
    const events = yield* chrome.events;
    const decide = signInRules();
    const schoolAnswered = yield* Deferred.make<void>();

    const send = (requestId: string, answer: Answer) => {
      if (answer.act === "goOn") return browser("Fetch.continueResponse", { requestId });
      if (answer.act === "refuse") return browser("Fetch.failRequest", { requestId, errorReason: "BlockedByClient" });
      return browser("Fetch.fulfillRequest", { requestId, ...(answer.act === "take" ? lastPage : { responseCode: 204 }) });
    };

    const deciding = Effect.gen(function* () {
      for (;;) {
        const { params: paused } = yield* PubSub.take(events);
        if (!(paused instanceof Paused || paused instanceof Unread)) continue;
        const answer = yield* Effect.orElseSucceed(
          Effect.try(() => decide(paused)),
          (): Answer => ({ act: "refuse" }),
        );
        yield* Deferred.succeed(schoolAnswered, undefined);
        const sent = Effect.ignore(send(paused.id, answer));
        const last = Effect.timeoutOption(sent, lastWordWithin);
        if (answer.act === "take") return yield* Effect.as(last, answer.address);
        if (answer.act === "refuse" && answer.end !== undefined) return yield* Effect.andThen(last, answer.end);
        yield* Effect.forkScoped(sent);
      }
    });

    const silent = Effect.gen(function* () {
      yield* Effect.sleep(firstAddressWithin);
      if (yield* Deferred.isDone(schoolAnswered)) return yield* Effect.never;
      return yield* new SignInEnded({ reason: "noAnswer" });
    });

    const closed = Effect.gen(function* () {
      for (;;) {
        yield* Effect.sleep(pagesAskedEvery);
        const open = yield* Effect.match(browser("Target.getTargets", {}), { onFailure: () => true, onSuccess: ({ targetInfos }) => targetInfos.some(({ type }) => type === "page") });
        if (!open) return yield* new SignInEnded({ reason: "closed" });
      }
    });

    const ended = Effect.andThen(chrome.ended, new SignInEnded({ reason: "chromeEnded" }));

    yield* browser("Fetch.enable", { patterns: patternsOf(page) });
    yield* browser("Target.createTarget", { url: page.address, newWindow: true });
    return yield* Effect.raceAllFirst([deciding, silent, closed, ended]);
  });

export const signInWindows = (data: string, table: ProcessTable = processTable()) => {
  const open = new Set<string>();

  const removal = (layout: Layout) =>
    Effect.catch(removed(layout, table), (failure) => {
      const why = failure._tag === "ProfileHeld" ? failure.reason : failure._tag === "SetupFailed" ? failure.setup : reasonOf(failure.cause);
      return Effect.logWarning(`the folder of a sign-in window not removed: ${why}`);
    });

  const clear = Effect.suspend(() =>
    Effect.forEach(
      signInLayouts(data).filter(({ root }) => !open.has(root)),
      removal,
      { discard: true },
    ),
  );

  const folder = Effect.acquireRelease(
    Effect.sync(() => {
      const layout = signInLayout(data, crypto.randomUUID());
      open.add(layout.root);
      return layout;
    }),
    (layout) => Effect.andThen(removal(layout), Effect.sync(() => open.delete(layout.root))),
  );

  const signIn = <E>({ page, instrument = Effect.succeed, ...options }: SignInOptions<E>) =>
    Effect.scoped(
      Effect.gen(function* () {
        yield* clear;
        const layout = yield* folder;
        yield* prepared(layout);
        const chrome = yield* generation({ ...options, layout, table, signIn: page });
        return yield* addressFrom(yield* instrument(chrome), page);
      }),
    );

  return { clear, signIn };
};
