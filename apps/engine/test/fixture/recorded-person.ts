import { describe, expect, test } from "bun:test";
import { Effect, Exit, Fiber, Schedule, Scope } from "effect";
import { AccountLease } from "../../src/dispatch.ts";
import { siteRecipeWith } from "../edited-recipe.ts";
import { signedInAs } from "./recording.ts";
import { type Answer, connectedAccount, inAnotherForm, inWindow, onOwnWebsite, reads, recordedIn, secondOrigin, signedInAtSecond, websiteOrigin } from "./websites.ts";

const signIn = { said: "AccountIdentityUnverified", next: "sign_in_again" };
const noPage = { said: "SessionUnavailable", next: "navigate" };
const otherPerson = { said: "SessionChanged", next: "sign_in_again" };
const waits = { said: "CoolingDown", next: "wait_until" };

const ada: Answer = () => Response.json({ account: { id: "a" } });
const nobody: Answer = () => Response.json({ error: "signed-out" }, { status: 401 });

const signedOut = `fetch("/session", { method: "DELETE" }).then(({ status }) => status)`;

const at = { [websiteOrigin]: "the sign-in origin", [secondOrigin]: "the second origin" };

const unnamed = [
  [websiteOrigin, "says that nobody is signed in", nobody, signIn, signIn],
  [websiteOrigin, "answers in another form", inAnotherForm, signIn, signIn],
  [secondOrigin, "names the other person", undefined, otherPerson, otherPerson],
  [secondOrigin, "asks to wait", () => Response.json({}, { status: 429, headers: { "retry-after": "2" } }), waits, otherPerson],
  [secondOrigin, "says that nobody is signed in", nobody, signIn, otherPerson],
  [secondOrigin, "answers in another form", inAnotherForm, signIn, otherPerson],
] as const;

describe("a recording in an account with two origins, after another person signed in at one of them", () => {
  for (const [origin, what, answer, first, later] of unnamed)
    test(`opens no page and sends nothing as that person when ${at[origin]} ${what}, also once a tool of the account answered`, async () => {
      const seen = await onOwnWebsite(({ website, started, kept }) =>
        Effect.gen(function* () {
          const { account } = yield* connectedAccount();
          const recording = yield* recordedIn(account, origin);
          yield* recording.show;
          yield* inWindow(started, signedInAs("a"));
          const own = yield* recording.opens;
          yield* recording.show;
          yield* inWindow(started, origin === secondOrigin ? signedInAtSecond("b") : signedInAs("b"));
          website.answers(answer, origin);
          if (origin === websiteOrigin) website.answers(ada, secondOrigin);
          const during = [yield* recording.opens, yield* recording.looks, yield* recording.sends];
          yield* reads(account);
          if (origin === secondOrigin) website.answers(undefined);
          if (first === waits) yield* Effect.sleep("2500 millis");
          const reopened = yield* Effect.repeat(recording.opens, { until: ({ said }) => said !== "SessionUnavailable", schedule: Schedule.max([Schedule.spaced("500 millis"), Schedule.recurs(5)]) });
          const after = [reopened, yield* recording.looks, yield* recording.sends];
          yield* recording.end;
          return { own: own.said, during, after, asBen: website.seen().filter((page) => page.includes("Ben")), names: (yield* kept(account)).includes("Ben") || recording.answers.join().includes("Ben") };
        }),
      );
      expect(seen).toEqual({ own: "navigated", during: [first, noPage, noPage], after: [later, noPage, noPage], asBen: [], names: false });
    }, 120_000);

  test("opens no page when its question sends a cookie as a header and the website renamed that cookie", async () => {
    const recipe = siteRecipeWith({ "operations.session.request": { headers: { "x-csrf-token": "{csrf}" }, slots: { csrf: { from: "auth", value: "csrf" } } } });
    const seen = await onOwnWebsite(
      ({ website, started, kept }) =>
        Effect.gen(function* () {
          const { account } = yield* connectedAccount();
          const recording = yield* recordedIn(account);
          yield* recording.show;
          yield* inWindow(started, signedInAs("a"));
          const own = yield* recording.opens;
          website.signsIn(async (reply) => {
            const headers = new Headers();
            for (const line of reply.headers.getSetCookie()) headers.append("set-cookie", line.replace(/^csrf=/u, "xt="));
            headers.append("set-cookie", "csrf=; Path=/; Max-Age=0");
            return new Response(await reply.text(), { headers });
          });
          yield* recording.show;
          yield* inWindow(started, signedInAs("b"));
          website.answers(ada, secondOrigin);
          const steps = [yield* recording.opens, yield* recording.looks, yield* recording.sends];
          yield* recording.end;
          return { own: own.said, steps, asBen: website.seen().filter((page) => page.includes("Ben")), names: (yield* kept(account)).includes("Ben") || recording.answers.join().includes("Ben") };
        }),
      { recipe },
    );
    expect(seen).toEqual({ own: "navigated", steps: [signIn, noPage, noPage], asBen: [], names: false });
  }, 120_000);
});

test("a recording stays closed after the person signed out in its window", async () => {
  const seen = await onOwnWebsite(({ website, started }) =>
    Effect.gen(function* () {
      const { account } = yield* connectedAccount();
      const recording = yield* recordedIn(account);
      yield* recording.show;
      yield* inWindow(started, signedInAs("a"));
      yield* recording.opens;
      yield* recording.show;
      yield* inWindow(started, signedOut);
      const step = yield* recording.opens;
      yield* recording.end;
      return { step, website: website.seen() };
    }),
  );
  expect(seen).toEqual({ step: signIn, website: ["/own/notes as Ada", "/own/notes as Ada"] });
}, 120_000);

for (const [what, expression, step] of [
  ["opens after a window without a sign-in", "1", { said: "navigated", standing: "signedOut" }],
  ["stays closed after the same person signed in again", signedInAs("a"), signIn],
  ["stays closed after another person signed in at the second origin", signedInAtSecond("b"), signIn],
] as const)
  test(`a recording in an account that knows its person at the sign-in origin alone ${what}`, async () => {
    const seen = await onOwnWebsite(({ started }) =>
      Effect.gen(function* () {
        const { account } = yield* connectedAccount([websiteOrigin]);
        const recording = yield* recordedIn(account);
        yield* recording.show;
        yield* inWindow(started, expression);
        const answer = yield* recording.opens;
        yield* recording.end;
        return answer;
      }),
    );
    expect(seen).toEqual(step);
  }, 120_000);

const seeded = (from: number) => {
  let seed = from;
  return () => {
    seed = (seed * 1_664_525 + 1_013_904_223) % 4_294_967_296;
    return seed / 4_294_967_296;
  };
};

const forms: ReadonlyArray<Answer | undefined> = [
  undefined,
  nobody,
  inAnotherForm,
  () => Response.json({}, { status: 429, headers: { "retry-after": "1" } }),
  () => new Response("", { status: 503 }),
  () => new Response("", { status: 403 }),
  () => new Response(null, { status: 302, headers: { location: "/home" } }),
  async (forward) => {
    await Bun.sleep(1_200);
    return forward();
  },
];

for (const seed of [1, 2, 3])
  test(`steps, tools and windows in random order ${seed} show nothing of another person`, async () => {
    const seen = await onOwnWebsite(({ website, started, kept }) =>
      Effect.gen(function* () {
        const random = seeded(seed * 7_919);
        const among = <A>(all: readonly [A, ...ReadonlyArray<A>] | ReadonlyArray<A>, otherwise: A) => all[Math.floor(random() * all.length)] ?? otherwise;
        const { account } = yield* connectedAccount();
        let recording = yield* recordedIn(account);
        const recordings = [recording];
        const steps: Array<string> = [];
        let isOver = false;
        const until = (work: Effect.Effect<unknown>, pause: () => number) =>
          Effect.gen(function* () {
            while (!isOver) {
              yield* work;
              yield* Effect.sleep(pause());
            }
          });
        const acting = Effect.suspend(() => Effect.map(among([recording.opens, recording.opens, recording.looks, recording.sends], recording.opens), ({ said }) => void steps.push(said)));
        let isCalm = false;
        const answering = Effect.sync(() => (isCalm ? website.answers(undefined) : website.answers(among(forms, undefined), among([websiteOrigin, secondOrigin], websiteOrigin))));
        const services = yield* Effect.context<AccountLease>();
        const working = yield* Effect.forEach([until(acting, () => random() * 250), until(answering, () => 200 + random() * 900), until(Effect.provideContext(reads(account), services), () => 500 + random() * 2_500)], (work) => Effect.forkChild(work));
        let windows = 0;
        const reopened: Array<boolean> = [];
        const asBen: Array<string> = [];
        for (const person of ["b", "a", "b", "a", "b"]) {
          const window = yield* Scope.make();
          const opened = yield* Effect.exit(random() < 0.5 ? Effect.asVoid(Scope.provide(Effect.flatMap(AccountLease, (lease) => lease.window(account, websiteOrigin)), window)) : Effect.asVoid(recording.show));
          const does = person === "b" ? among([signedInAs("b"), signedInAtSecond("b")], signedInAs("b")) : `Promise.all([${signedInAs("a")}, ${signedInAtSecond("a")}])`;
          const isSignedIn = Exit.isSuccess(opened) && Exit.isSuccess(yield* Effect.exit(inWindow(started, does)));
          if (isSignedIn) windows += 1;
          yield* Scope.close(window, Exit.void);
          const pages = website.seen().length;
          yield* Effect.sleep(2_000 + random() * 1_500);
          if (person === "b") asBen.push(...website.seen().slice(pages).filter((page) => page.includes("Ben")));
          if (isSignedIn && person === "a") {
            isCalm = true;
            const from = steps.length;
            reopened.push(yield* Effect.repeat(Effect.sync(() => steps.slice(from).includes("navigated")), { until: (isThere) => isThere, schedule: Schedule.max([Schedule.spaced("100 millis"), Schedule.recurs(200)]) }));
            isCalm = false;
          }
          if (random() < 0.3) {
            yield* recording.end;
            recording = yield* recordedIn(account, among([websiteOrigin, secondOrigin], websiteOrigin));
            recordings.push(recording);
          }
        }
        isOver = true;
        yield* Effect.forEach(working, Fiber.join);
        yield* recording.end;
        return { isActive: windows >= 3 && reopened.length > 0, isReopened: reopened.every(Boolean), asBen, names: (yield* kept(account)).includes("Ben") || recordings.some(({ answers }) => answers.join().includes("Ben")) };
      }),
    );
    expect(seen).toEqual({ isActive: true, isReopened: true, asBen: [], names: false });
  }, 180_000);
