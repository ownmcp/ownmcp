import { describe, expect, test } from "bun:test";
import type { AuthorInput } from "@ownmcp.dev/contracts/authoring";
import { Deferred, Effect, Exit, Fiber, Option, Result, Schedule, Scope } from "effect";
import { AccountTurns } from "../../src/account-turns.ts";
import { AccountRegistry, Recipes } from "../../src/accounts.ts";
import { Authoring } from "../../src/authoring.ts";
import { deleteCaptures } from "../../src/capture-actions.ts";
import { Connects } from "../../src/connect.ts";
import { AccountLease } from "../../src/dispatch.ts";
import { owner, Principal } from "../../src/profiles.ts";
import { journalCellsWith } from "../journal-cells.ts";
import { integration } from "../platform-engine.ts";
import { closesWindow, inPageOf, signedInAs } from "./recording.ts";
import { assistant, connectedAccount, inAnotherForm, inEngine, inWindow, living, lowered, onOwnWebsite, recordedIn, type Answer, websiteOrigin } from "./websites.ts";

const signedOutAccount = Effect.gen(function* () {
    const { account, connection } = yield* connectedAccount();
    yield* (yield* AccountRegistry).apply(account, { _tag: "SignedOutSeen", connection });
    return account;
  });

const heldOf = (account: string) =>
  Effect.gen(function* () {
    const held = (yield* (yield* AccountRegistry).known).find((row) => row.account === account)?.held;
    return held === undefined || !("connection" in held) ? undefined : { connection: held.connection, isMarked: "signedOut" in held && held.signedOut === true };
  });

const acting = (id: string) =>
  Effect.map(Authoring, ({ act }) => {
    let after = id;
    return (input: AuthorInput) =>
      Effect.map(Effect.result(act(assistant, id, input)), (answer) => {
        if (Result.isFailure(answer)) return answer.failure._tag === "AuthorFailure" ? answer.failure.cause._tag : answer.failure._tag;
        after = answer.success.id;
        return answer.success.outcome;
      }).pipe((done) => ({ done, last: () => after }));
  });

const controls = (act: Effect.Success<ReturnType<typeof acting>>, origin: string, from: string) =>
  Effect.gen(function* () {
    let after = from;
    const outcomes: Array<string> = [];
    const step = (input: (after: string) => AuthorInput) =>
      Effect.gen(function* () {
        const { done, last } = act(input(after));
        outcomes.push(yield* done);
        after = last();
      });
    yield* step((after) => ({ action: "navigate", after, address: `${origin}/controls` }));
    yield* step((after) => ({ action: "type", after, target: { role: "textbox", name: "Note" }, text: "Tamsin" }));
    yield* step((after) => ({ action: "click", after, target: { role: "button", name: "Save" } }));
    return { outcomes, after };
  });

const visits = {
  "the person signs in": { does: signedInAs("a"), after: ["navigated", "delivered", "delivered"], repaired: true },
  "the person stops at a check page": { does: `location.assign("/checkpoint/challenge/token-7")`, after: ["navigated", "delivered", "delivered"], repaired: false },
} as const;

describe("a recording in an account that is marked as signed out", () => {
  for (const [what, { does, after, repaired }] of Object.entries(visits))
    test(`runs every action before and after the window, in the same recording, when ${what}`, async () => {
      const seen = await inEngine(({ site, started }) =>
        Effect.gen(function* () {
          const account = yield* signedOutAccount;
          const authoring = yield* Authoring;
          const id = yield* authoring.start(assistant, { account, address: `${site.origin}/`, tasks: ["Save a note"] });
          const act = yield* acting(id);
          const first = yield* heldOf(account);
          const before = yield* controls(act, site.origin, id);
          yield* authoring.show(assistant, id);
          yield* inPageOf(started.at(-1), does);
          yield* closesWindow(started.at(-1));
          const second = yield* controls(act, site.origin, before.after);
          const last = yield* heldOf(account);
          const end = yield* authoring.end(assistant, id);
          return { before: before.outcomes, after: second.outcomes, marked: [first?.isMarked, last?.isMarked], raised: (last?.connection ?? 0) - (first?.connection ?? 0), end: end.state };
        }),
      );
      expect(seen).toEqual({ before: ["navigated", "delivered", "delivered"], after: [...after], marked: [true, !repaired], raised: repaired ? 1 : 0, end: "done" });
    }, 120_000);

  test("refuses each action once its recipe is withdrawn", async () => {
    const seen = await inEngine(({ site }) =>
      Effect.gen(function* () {
        const account = yield* signedOutAccount;
        const authoring = yield* Authoring;
        const id = yield* authoring.start(assistant, { account, address: `${site.origin}/`, tasks: [] });
        const act = yield* acting(id);
        const before = yield* controls(act, site.origin, id);
        const recipes = yield* Recipes;
        recipes.withdraw([Option.getOrThrow(recipes.of(integration))]);
        const pages = (yield* site.count("page")).requests;
        const after = yield* controls(act, site.origin, before.after);
        const again = yield* Effect.result(authoring.start(assistant, { account, address: `${site.origin}/`, tasks: [] }));
        return { before: before.outcomes, after: after.outcomes, pages: (yield* site.count("page")).requests - pages, again: again._tag };
      }),
    );
    expect(seen).toMatchObject({ before: ["navigated", "delivered", "delivered"], pages: 0, again: "Failure" });
    expect(seen.after.every((outcome) => outcome !== "navigated" && outcome !== "delivered")).toBe(true);
  }, 120_000);
});

test("the journal names neither the address nor the text of a recording without an account, and one in an account names its website", async () => {
  const seen = await inEngine(({ root, site }) =>
    Effect.gen(function* () {
      const authoring = yield* Authoring;
      const words = [new URL(site.origin).hostname, "Tamsin"];
      const recorded = (account?: string) =>
        Effect.gen(function* () {
          const id = yield* authoring.start(assistant, { ...(account === undefined ? {} : { account }), address: `${site.origin}/controls`, tasks: ["Save a note"] });
          const { outcomes } = yield* controls(yield* acting(id), site.origin, id);
          yield* authoring.end(assistant, id);
          return outcomes;
        });
      const free = yield* recorded();
      const afterFree = yield* journalCellsWith(root, words);
      yield* recorded(yield* signedOutAccount);
      return { free, afterFree, afterAccount: yield* journalCellsWith(root, words) };
    }),
  );
  expect(seen).toEqual({ free: ["navigated", "delivered", "delivered"], afterFree: [], afterAccount: ["claim.origin"] });
}, 120_000);

test("an action that is under way when the person deletes its recording sends nothing, and the recording says why it ended", async () => {
  const isOpened = Deferred.makeUnsafe<void>();
  let opened = 0;
  const seen = await inEngine(
    ({ site }) =>
      Effect.gen(function* () {
        const authoring = yield* Authoring;
        const id = yield* authoring.start(assistant, { address: `${site.origin}/controls`, tasks: [] });
        const first = yield* authoring.act(assistant, id, { action: "navigate", after: id, address: `${site.origin}/controls` });
        const running = yield* Effect.forkChild(Effect.flip(authoring.act(assistant, id, { action: "click", after: first.id, target: { role: "button", name: "Save" } })));
        yield* Deferred.await(isOpened);
        const { deletion } = yield* Effect.provideService(deleteCaptures({ site: new URL(site.origin).host }), Principal, owner);
        const answer = yield* Fiber.join(running);
        yield* Effect.sleep("2 seconds");
        return { deletion, answer, effects: (yield* site.count("saved")).effects };
      }),
    { seam: (store) => ({ ...store, openIn: (...given) => Effect.tap(store.openIn(...given), () => (++opened === 2 ? Effect.andThen(Deferred.succeed(isOpened, undefined), Effect.sleep("2 seconds")) : Effect.void)) }) },
  );
  expect(seen).toMatchObject({ deletion: { result: "erased" }, answer: { _tag: "RecordingOver", ended: { reason: "The recording was deleted." } }, effects: 0 });
}, 120_000);

const unclear = { said: "AccountIdentityUnverified", next: "navigate" };

const noPage = { said: "SessionUnavailable", next: "navigate" };

const strange = {
  "asks to wait with a 429": [() => Response.json({}, { status: 429, headers: { "retry-after": "2" } }), { said: "CoolingDown", next: "wait_until" }],
  "asks to wait with a 503": [() => new Response("", { status: 503, headers: { "retry-after": "2" } }), { said: "CoolingDown", next: "wait_until" }],
  "is down with a 503": [() => new Response("", { status: 503 }), unclear],
  "refuses with a 403": [() => new Response("", { status: 403 }), unclear],
  "answers in another form": [inAnotherForm, { said: "AccountIdentityUnverified", next: "sign_in_again" }],
} as const satisfies Record<string, readonly [Answer, object]>;

describe("a recording after another person signed in in a window of its account", () => {
  for (const [what, [answer, first]] of Object.entries(strange))
    for (const isMarked of answer === inAnotherForm ? [false, true] : [false])
      test(`opens no page and sends nothing as that person when the website ${what}, in an account ${isMarked ? "marked as signed out" : "that is signed in"}`, async () => {
        const seen = await onOwnWebsite(({ website, started, kept }) =>
          Effect.gen(function* () {
            const account = isMarked ? yield* signedOutAccount : (yield* connectedAccount()).account;
            const recording = yield* recordedIn(account);
            yield* recording.show;
            yield* inWindow(started, signedInAs("b"));
            website.answers(answer);
            const during = [yield* recording.opens, yield* recording.looks];
            yield* recording.sends;
            website.answers(undefined);
            if (first.said === "CoolingDown") yield* Effect.sleep("2500 millis");
            const later = [yield* recording.looks, yield* recording.opens, yield* recording.sends];
            yield* recording.end;
            return { during, later, website: website.seen(), names: (yield* kept(account)).includes("Ben") || recording.answers.join().includes("Ben") };
          }),
        );
        expect(seen).toEqual({
          during: [first, noPage],
          later: [noPage, { said: "SessionChanged", next: "sign_in_again" }, noPage],
          website: [],
          names: false,
        });
      }, 120_000);

  test("asks before the first page also when the window was the one of the app", async () => {
    const seen = await onOwnWebsite(({ website, started, kept }) =>
      Effect.gen(function* () {
        const { account } = yield* connectedAccount();
        const recording = yield* recordedIn(account);
        const before = yield* recording.opens;
        const window = yield* Scope.make();
        yield* Scope.provide((yield* AccountLease).window(account, websiteOrigin), window);
        yield* inWindow(started, signedInAs("b"));
        yield* Scope.close(window, Exit.void);
        const after = [yield* recording.opens, yield* recording.looks];
        yield* recording.end;
        const next = yield* recordedIn(account);
        const again = yield* next.opens;
        yield* next.end;
        return { before: before.said, after, again, website: website.seen(), names: (yield* kept(account)).includes("Ben") };
      }),
    );
    expect(seen).toEqual({ before: "navigated", after: [{ said: "SessionChanged", next: "sign_in_again" }, noPage], again: { said: "SessionChanged", next: "sign_in_again" }, website: ["/own/notes as public"], names: false });
  }, 120_000);

  test("sees nothing of that person while and after the app checks a sign-in again", async () => {
    const seen = await onOwnWebsite(({ website, started, kept }) =>
      Effect.gen(function* () {
        const { account } = yield* connectedAccount();
        const recording = yield* recordedIn(account);
        yield* recording.opens;
        const connects = yield* Connects;
        const { attempt } = yield* connects.start({ account });
        const reaches = (isThere: (state: string) => boolean) => Effect.repeat(connects.follow(attempt), { until: ({ state }) => isThere(state), schedule: Schedule.spaced("50 millis") }).pipe(Effect.timeout("40 seconds"));
        yield* reaches((state) => state === "waiting");
        yield* Effect.exit(inWindow(started, signedInAs("b")));
        const during = [(yield* recording.opens).said, (yield* recording.opens).said];
        const ended = yield* Effect.flip(reaches(() => false));
        const after = yield* recording.opens;
        yield* recording.end;
        return { during, ended: ended._tag, after, pages: website.seen().filter((page) => page.includes("Ben") || page.includes("as b")), names: (yield* kept(account)).includes("Ben") || recording.answers.join().includes("Ben") };
      }),
    );
    expect(seen).toMatchObject({ ended: "AccountIdentityMismatch", pages: [], names: false });
  }, 120_000);
});

describe("the first recording of an account after the engine started", () => {
  const whenAsked = (answer: Answer) =>
    onOwnWebsite(({ website }) =>
      Effect.gen(function* () {
        const { account } = yield* connectedAccount();
        website.answers(answer);
        const recording = yield* recordedIn(account);
        const first = yield* recording.opens;
        website.answers(inAnotherForm);
        const second = yield* recording.opens;
        yield* recording.end;
        return { first, second, website: website.seen() };
      }),
    );

  test("refuses another person before the first page, also once the website answers in another form", async () => {
    expect(await whenAsked(() => Response.json({ account: { id: "b" } }))).toEqual({ first: { said: "SessionChanged", next: "sign_in_again" }, second: { said: "AccountIdentityUnverified", next: "sign_in_again" }, website: [] });
  }, 120_000);

  test("stays closed while the website is down, and opens once it answers in another form", async () => {
    expect(await whenAsked(() => new Response("", { status: 503 }))).toEqual({ first: unclear, second: { said: "navigated", standing: "unknown" }, website: ["/own/notes as public"] });
  }, 120_000);
});

describe("a recording in an account whose website answers the question who is signed in in another form", () => {
  test("goes on after a window in which nobody signed in, and stays closed after a new sign-in", async () => {
    const seen = await onOwnWebsite(({ website, started }) =>
      Effect.gen(function* () {
        const { account } = yield* connectedAccount();
        const recording = yield* recordedIn(account);
        yield* recording.show;
        yield* inWindow(started, signedInAs("a"));
        const own = yield* recording.opens;
        website.answers(inAnotherForm);
        yield* recording.show;
        yield* inWindow(started, `document.cookie = "visits=7; path=/"; 1`);
        const same = [yield* recording.opens, yield* recording.sends];
        yield* recording.show;
        yield* inWindow(started, signedInAs("a"));
        const anew = [yield* recording.opens, yield* recording.opens];
        yield* recording.end;
        return { own, same, anew, website: website.seen() };
      }),
    );
    const signIn = { said: "AccountIdentityUnverified", next: "sign_in_again" };
    expect(seen).toEqual({
      own: { said: "navigated", standing: "signedIn" },
      same: [{ said: "navigated", standing: "unknown" }, { said: "delivered", standing: "unknown" }],
      anew: [signIn, signIn],
      website: ["/own/notes as Ada", "/own/notes as Ada", "/own/notes as Ada", "/own/send as Ada", "/own/notes as Ada"],
    });
  }, 120_000);

  test("asks again on the same page once the website answers, and leaves a website alone that asked to wait", async () => {
    const seen = await onOwnWebsite(({ website }) =>
      Effect.gen(function* () {
        const { account } = yield* connectedAccount();
        const recording = yield* recordedIn(account);
        yield* recording.opens;
        website.answers(() => new Response("", { status: 503 }));
        const down = yield* recording.opens;
        website.answers(undefined);
        const up = yield* recording.looks;
        website.answers(() => Response.json({}, { status: 429, headers: { "retry-after": "600" } }));
        const slow = yield* recording.opens;
        const asked = website.questions();
        const still = [yield* recording.looks, yield* recording.looks];
        yield* recording.end;
        return { standing: [down, up, slow, ...still].map(({ standing }) => standing), more: website.questions() - asked };
      }),
    );
    expect(seen).toEqual({ standing: ["unknown", "signedOut", "unknown", "unknown", "unknown"], more: 0 });
  }, 120_000);
});

const cuts = {
  "the assistant cancels its call": (_: string, running: Fiber.Fiber<unknown>) => Fiber.interrupt(running),
  "the access goes down to reading": (account: string) => Effect.orDie(lowered(account)),
  "the person pauses the account": (account: string) => Effect.flatMap(AccountTurns, ({ pause }) => pause(account)),
} as const;

describe("a recording that is cut while Chrome starts", () => {
  for (const [what, cut] of Object.entries(cuts))
    for (const after of [50, 300, 900])
      test(`leaves no Chrome when ${what} after ${after} ms`, async () => {
        const seen = await inEngine(({ site, started }) =>
          Effect.gen(function* () {
            const { account } = yield* connectedAccount([site.origin]);
            const authoring = yield* Authoring;
            const id = yield* authoring.start(assistant, { account, address: `${site.origin}/`, tasks: [] });
            const running = yield* Effect.forkChild(Effect.result(authoring.act(assistant, id, { action: "navigate", after: id, address: `${site.origin}/next` })));
            yield* Effect.sleep(after);
            yield* cut(account, running);
            yield* Effect.exit(Fiber.join(running));
            yield* Effect.exit(authoring.end(assistant, id));
            yield* Effect.sleep("1500 millis");
            const left = Effect.sync(() => living(started));
            return yield* Effect.repeat(left, { until: (count) => count === 0, schedule: Schedule.max([Schedule.spaced("250 millis"), Schedule.recurs(40)]) });
          }),
        );
        expect(seen).toBe(0);
      }, 60_000);
});
