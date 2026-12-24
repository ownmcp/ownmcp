import { describe, expect, test } from "bun:test";
import { Clock, Duration, Effect, Fiber } from "effect";
import { TestClock } from "effect/testing";
import { siteRecipeWith } from "../test/edited-recipe.ts";
import { type CheckAnswer, signInArrivals, type Verdict } from "./sign-in-arrival.ts";

const origin = "http://127.0.0.1:8787";

const { document } = siteRecipeWith({ "auth.checkpoint": [{ location: "/checkpoint/challenge" }], "auth.signedOut": [{ location: "/login" }] });

const signedOut: CheckAnswer = { _tag: "SignedOut" };

type Window = { readonly goes: (address: string, page?: string) => Effect.Effect<void>; readonly gone: (page: string) => Effect.Effect<void>; readonly after: (seconds: number) => Effect.Effect<void>; readonly checks: () => ReadonlyArray<number> };

const seenIn = (use: (window: Window) => Effect.Effect<unknown>, answer: (check: number) => CheckAnswer = () => signedOut, lasts = 0) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { shows, gone, verdict } = signInArrivals(document, origin);
      const checks: Array<number> = [];
      const answered = Effect.map(Clock.currentTimeMillis, (now) => answer(checks.push(now / 1_000)));
      const check = lasts === 0 ? answered : Effect.tap(answered, () => Effect.sleep(Duration.seconds(lasts)));
      const watching = yield* Effect.forkChild(verdict(check));
      const goes = (address: string, page = "first") => shows(page, URL.parse(address, origin)?.href ?? address);
      yield* goes("/");
      yield* use({ goes, gone, after: (seconds) => TestClock.adjust(Duration.seconds(seconds)), checks: () => [...checks] });
      const exit = watching.pollUnsafe();
      const verdictOf: Verdict | undefined = exit === undefined ? undefined : yield* Fiber.join(watching);
      return { checks, verdict: verdictOf };
    }).pipe(Effect.provide(TestClock.layer())),
  );

const visits = (addresses: ReadonlyArray<string>) => ({ goes, after }: Window) => Effect.forEach(addresses, (address) => Effect.andThen(goes(address), after(10)));

describe("a page of the sign-in window", () => {
  test("that moves on every half second for a minute is checked 1, 15 and 60 seconds after its last address, and not before", async () => {
    let before: ReadonlyArray<number> = [];
    const seen = await seenIn(({ goes, after, checks }) =>
      Effect.gen(function* () {
        for (let step = 0; step < 120; step++) yield* Effect.andThen(goes(`/step/${step}`), after(0.5));
        before = checks();
        yield* after(60);
      }),
    );
    expect({ before, ...seen }).toEqual({ before: [], checks: [60.5, 74.5, 119.5], verdict: undefined });
  });

  test("of a site that stays signed out is checked at most 10 times, at least 5 seconds apart, and then the person closes the window", async () => {
    const { checks, verdict } = await seenIn(({ goes, after }) => Effect.forEach(Array.from({ length: 60 }), (_, step) => Effect.andThen(goes(`/news/${step}`), after(2))));
    const gaps = checks.slice(1).map((at, index) => at - (checks[index] ?? 0));
    expect({ checks: checks.length, apart: Math.min(...gaps) >= 5, verdict }).toEqual({ checks: 10, apart: true, verdict: { _tag: "AsksNoMore" } });
  });

  test.each([
    ["at the login page and at a security check, however often they load", ["/login", "/checkpoint/challenge/1", "/login?again", "/checkpoint/challenge/2", "/login/password"], 0],
    ["at the start page without a sign-in", ["/", "/"], 0],
    ["at the start page after an empty page and a page of Chrome", ["about:blank", "/", "chrome://newtab/", "/"], 0],
    ["at the start page after the login page", ["/login", "/"], 1],
    ["at the start page after another site", ["https://accounts.example/", "/"], 1],
    ["at another site and at another port", ["https://accounts.example/home", "http://127.0.0.1:8788/home"], 0],
    ["at one address that is reported again", ["/home", "/home", "/home"], 2],
  ])("%s gets its number of checks", async (_, addresses, checks) => {
    expect((await seenIn(visits(addresses))).checks.length).toBe(checks);
  });

  test("that a popup opened is checked like any other, and one that has closed is not", async () => {
    const popup = (closes: boolean) => ({ goes, gone, after }: Window) =>
      Effect.gen(function* () {
        yield* goes("/login");
        yield* goes("/welcome", "popup");
        yield* after(0.5);
        if (closes) yield* gone("popup");
        yield* after(60);
      });
    expect([(await seenIn(popup(false))).checks, (await seenIn(popup(true))).checks]).toEqual([[1, 15, 60], []]);
  });

  test("that stays at the start page while a popup signs in at another site is checked once the popup has closed", async () => {
    let during: ReadonlyArray<number> = [];
    const seen = await seenIn(({ goes, gone, after, checks }) =>
      Effect.gen(function* () {
        yield* goes("https://accounts.example/", "popup");
        yield* after(30);
        during = checks();
        yield* gone("popup");
        yield* after(30);
      }),
    );
    expect({ during, checks: seen.checks }).toEqual({ during: [], checks: [31, 45] });
  });

  test("that was asked for is checked again once a popup has closed that was at another site", async () => {
    const seen = await seenIn(({ goes, gone, after }) =>
      Effect.gen(function* () {
        yield* goes("/en/");
        yield* after(10);
        yield* goes("https://accounts.example/", "popup");
        yield* after(30);
        yield* gone("popup");
        yield* after(60);
      }),
    );
    expect(seen.checks).toEqual([1, 15, 41, 55, 100]);
  });

  test("that is being checked when a popup from another site closes is checked again 5 seconds after that check", async () => {
    const seen = await seenIn(
      ({ goes, gone, after }) =>
        Effect.gen(function* () {
          yield* goes("/en/");
          yield* goes("https://accounts.example/", "popup");
          yield* after(1.5);
          yield* gone("popup");
          yield* after(10);
        }),
      () => signedOut,
      2,
    );
    expect(seen.checks).toEqual([1, 8]);
  });

  test("that stays at the start page is checked after a popup that came back to the start page from another site has closed", async () => {
    const seen = await seenIn(({ goes, gone, after }) =>
      Effect.gen(function* () {
        yield* goes("https://accounts.example/", "popup");
        yield* after(10);
        yield* goes("/", "popup");
        yield* after(0.5);
        yield* gone("popup");
        yield* after(60);
      }),
    );
    expect(seen.checks).toEqual([11.5, 25.5, 70.5]);
  });

  test("that arrives within 5 seconds after a check waits for their end, and is checked only if it still rests there", async () => {
    const second = (leaves: boolean) => ({ goes, after }: Window) =>
      Effect.gen(function* () {
        yield* goes("/one");
        yield* after(2);
        yield* goes("/two");
        yield* after(3);
        if (leaves) yield* goes("/login");
        yield* after(60);
      });
    expect([(await seenIn(second(false))).checks, (await seenIn(second(true))).checks]).toEqual([[1, 6, 17, 62], [1]]);
  });
});

describe("the answer to a check", () => {
  const until = 1_900_000_000_000;

  test.each<readonly [string, (check: number) => CheckAnswer, number, Verdict | undefined]>([
    ["a person closes the window", () => ({ _tag: "Subject", subject: "ann" }), 1, { _tag: "SignedIn" }],
    ["a person at the third check closes the window", (check) => (check === 3 ? { _tag: "Subject", subject: "ann" } : signedOut), 3, { _tag: "SignedIn" }],
    ["a refusal is the last one", () => ({ _tag: "Denied" }), 1, { _tag: "AsksNoMore", refusal: { _tag: "Denied" } }],
    ["a limit is the last one and keeps its time", () => ({ _tag: "Throttled", until, untilOrigin: "core" }), 1, { _tag: "AsksNoMore", refusal: { _tag: "Throttled", until, untilOrigin: "core" } }],
    ["a security check, no person and a changed site keep the window and are asked for at the next arrival", (check) => ({ _tag: (["Checkpoint", "NoSubject", "Changed"] as const)[check - 1] ?? "SignedOut" }), 5, undefined],
  ])("%s", async (_, answer, checks, verdict) => {
    const seen = await seenIn(visits(["/a", "/b", "/c", "/d", "/e"]), answer);
    expect({ checks: seen.checks.length, verdict: seen.verdict }).toEqual({ checks, verdict });
  });

  const person: CheckAnswer = { _tag: "Subject", subject: "ann" };

  const unopened: CheckAnswer = { _tag: "Unopened" };

  const unanswered: CheckAnswer = { _tag: "Unanswered" };

  const silent: CheckAnswer = { _tag: "Silent", probed: false };

  const silentAfterProbe: CheckAnswer = { _tag: "Silent", probed: true };

  const tenChecks = [1, 6, 11, 16, 21, 26, 31, 36, 41, 46];

  test.each<readonly [string, ReadonlyArray<CheckAnswer>, ReadonlyArray<number>, Verdict | undefined]>([
    ["a tab that does not open is tried again after 5 seconds, and a person then closes the window", [unopened, person], [1, 6], { _tag: "SignedIn" }],
    ["a check without an answer is repeated after 5 seconds, and a person then closes the window", [unanswered, person], [1, 6], { _tag: "SignedIn" }],
    ["two tabs in a row that do not open end the checks", [unopened, unopened, person], [1, 6], { _tag: "AsksNoMore" }],
    ["two tabs that do not open with a check between them do not end the checks", [unopened, unanswered, unopened, person], [1, 6, 11, 16], { _tag: "SignedIn" }],
    ["a Chrome that gives no answer is asked again after 5 seconds, and a person then closes the window", [silent, silent, person], [1, 6, 11], { _tag: "SignedIn" }],
    ["a site that never answers is asked 10 times, and the window stays", Array.from({ length: 11 }, () => unanswered), tenChecks, { _tag: "AsksNoMore" }],
    ["a Chrome that never answers is asked 10 times, and the attempt ends", Array.from({ length: 11 }, () => silent), tenChecks, { _tag: "ChromeSilent" }],
    ["nine checks without an answer of Chrome do not use up the 10, and a person then closes the window", [...Array.from({ length: 9 }, () => silent), unanswered, silent, person], [...tenChecks, 51, 56], { _tag: "SignedIn" }],
    ["a site that got 10 probes gets no other one, also when Chrome kept some of the answers", [unanswered, ...Array.from({ length: 11 }, () => silentAfterProbe)], tenChecks, { _tag: "AsksNoMore" }],
    ["a failed check does not use up one of the three times, and after them nobody asks again", [unanswered, signedOut, signedOut, signedOut, person], [1, 6, 15, 60], undefined],
    ["a person who signs in without a new address, as by a reload, closes the window 15 seconds after the arrival", [signedOut, person], [1, 15], { _tag: "SignedIn" }],
    ["a person who signs in without a new address later than that closes it 60 seconds after the arrival", [signedOut, signedOut, person], [1, 15, 60], { _tag: "SignedIn" }],
  ])("at a page that stays at its address: %s", async (_, answers, checks, verdict) => {
    expect(await seenIn(({ goes, after }) => Effect.andThen(goes("/home"), after(120)), (check) => answers[check - 1] ?? signedOut)).toEqual({ checks: [...checks], verdict });
  });

  test("a person who is signed in only 3 seconds after the popup has closed closes the window without a new address", async () => {
    const seen = await seenIn(
      ({ goes, gone, after }) =>
        Effect.gen(function* () {
          yield* goes("https://accounts.example/", "popup");
          yield* after(30);
          yield* gone("popup");
          yield* after(60);
        }),
      (check) => (check === 1 ? signedOut : person),
    );
    expect(seen).toEqual({ checks: [31, 45], verdict: { _tag: "SignedIn" } });
  });

  test("a Chrome that answers twice with nobody and then never again ends the attempt", async () => {
    const seen = await seenIn(visits(["/a", "/b", "/c", "/c", "/c", "/c", "/c", "/c"]), (check) => (check > 2 ? silent : signedOut));
    expect(seen).toEqual({ checks: [1, 11, 21, 26, 31, 36, 41, 46, 51, 56, 61, 66], verdict: { _tag: "ChromeSilent" } });
  });

  test.each(["/login", "/sign-up"])("a person who types at %s for 30 minutes keeps the window and its automatic end, and the sign-in then closes it", async (address) => {
    let during: ReadonlyArray<number> = [];
    const seen = await seenIn(
      ({ goes, after, checks }) =>
        Effect.gen(function* () {
          yield* goes(address);
          yield* after(1_800);
          during = checks();
          yield* goes("/home");
          yield* after(10);
        }),
      () => (during.length === 0 && address === "/sign-up" ? signedOut : person),
    );
    expect({ during: during.length, verdict: seen.verdict }).toEqual({ during: address === "/login" ? 0 : 3, verdict: { _tag: "SignedIn" } });
  });

  test("a page that has moved to the login page after a failed check is not asked for again", async () => {
    const seen = await seenIn(({ goes, after }) => Effect.gen(function* () {
      yield* goes("/home");
      yield* after(3);
      yield* goes("/login");
      yield* after(60);
    }), () => unanswered);
    expect(seen).toEqual({ checks: [1], verdict: undefined });
  });
});
