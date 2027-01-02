import { afterEach, describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import path from "node:path";
import type { AuthorInput } from "@ownmcp.dev/contracts/authoring";
import type { Grant } from "@ownmcp.dev/contracts/grant";
import { type Context, Deferred, Effect, Exit, Fiber, Layer, Logger, Option, Result, Schedule, Scope } from "effect";
import { Reactivity } from "effect/reactivity";
import { FixtureSite, fixedPorts, layerWith } from "../../../../fixtures/site/site.ts";
import type { Generation } from "../../../../packages/browser/supervisor.ts";
import { makeKeys } from "../../../../packages/browser/test/author.ts";
import { removeOnceReleased } from "../../../../packages/browser/test/removal.ts";
import { alive } from "../../../../packages/browser/test/support.ts";
import { Carrier } from "../../../../packages/mirror/carrier.ts";
import { Credentials } from "../../../../packages/mirror/credential.ts";
import { carrier } from "../../../../packages/mirror/test/support.ts";
import { AccountRegistry, Recipes } from "../../src/accounts.ts";
import { Authoring } from "../../src/authoring.ts";
import { AccountTurns } from "../../src/account-turns.ts";
import { inventory } from "../../src/accounts.ts";
import type { Accounts, PlatformTools } from "../../src/admission.ts";
import { Connects } from "../../src/connect.ts";
import { Mirror } from "../../src/daemon.ts";
import { AccountLease } from "../../src/dispatch.ts";
import { deleteCaptures } from "../../src/capture-actions.ts";
import type { Instrument } from "../../src/lease.ts";
import { actingAs, owner, Principal, Profiles, stdio } from "../../src/profiles.ts";
import { SavedAccounts } from "../../src/saved-accounts.ts";
import { foundIn } from "../../src/sign-in-finding.ts";
import { authoringIn } from "../authoring-engine.ts";
import { chromeBrowser, enrolmentWith } from "../connect-engine.ts";
import { journalCellsWith } from "../journal-cells.ts";
import { integration } from "../platform-engine.ts";
import { frontOver, type Rule } from "./harness.ts";
import { closesWindow, inPageOf, signedInAs, temporary } from "./recording.ts";

const roots: Array<string> = [];

afterEach(async () => {
  for (const root of roots.splice(0)) await removeOnceReleased(root);
});

const assistant = actingAs("default");

const everyAccount: Grant = { principal: { entry: "stdio", profile: "default" }, selection: { kind: "allAccounts", defaultLevel: "readWrite" }, newTools: "level", known: [], entries: [] };

type Services = Effect.Success<ReturnType<typeof authoringIn>> extends Context.Context<infer R> ? R : never;

interface World {
  readonly root: string;
  readonly site: FixtureSite["Service"];
  readonly started: ReadonlyArray<Generation>;
}

const inEngine = <A, E>(use: (world: World) => Effect.Effect<A, E, Services>, seam?: Parameters<typeof authoringIn>[3], ports: Parameters<typeof layerWith>[0]["ports"] = fixedPorts) =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const site = yield* FixtureSite;
        const root = temporary("ownmcp-authoring-");
        roots.push(root);
        writeFileSync(path.join(root, "profiles.json"), JSON.stringify({ profiles: [{ id: "default", desktopControl: true }], grants: [everyAccount] }));
        const started: Array<Generation> = [];
        const instrument: Instrument = (_, chrome) => Effect.as(Effect.sync(() => started.push(chrome)), chrome);
        const services = yield* authoringIn(root, enrolmentWith(chromeBrowser(root, instrument), "installed"), [site.origin, site.secondOrigin, `http://127.0.0.1:${fixedPorts.origin}`], seam);
        return yield* Effect.provideContext(use({ root, site, started }), services);
      }).pipe(Effect.provideService(Credentials, makeKeys().service), Effect.provideService(Carrier, carrier), Effect.provide(Reactivity.layer)),
    ).pipe(Effect.provide(Layer.merge(layerWith({ ports }), Logger.layer([])))),
  );

const connectedAccount = (origin: string) =>
  Effect.gen(function* () {
    const [saved, recipes] = [yield* SavedAccounts, yield* Recipes];
    const recipe = Option.getOrThrow(recipes.of(integration));
    const found = foundIn(recipe, recipes.sameIdOf(recipe), new Map([[origin, { _tag: "Subject", subject: "a" }]]));
    if (found._tag !== "Expected") return yield* Effect.die(new Error("The recipe finds nobody."));
    const published = yield* saved.publish(yield* saved.prepare(integration), found.person, "several");
    if (published._tag !== "Connected") return yield* Effect.die(new Error(`The account did not connect: ${published._tag}.`));
    return published;
  });

const signedOutAccount = (origin: string) =>
  Effect.gen(function* () {
    const { account, connection } = yield* connectedAccount(origin);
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
          const account = yield* signedOutAccount(site.origin);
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
        const account = yield* signedOutAccount(site.origin);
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
      yield* recorded(yield* signedOutAccount(site.origin));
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
    (store) => ({ ...store, openIn: (...given) => Effect.tap(store.openIn(...given), () => (++opened === 2 ? Effect.andThen(Deferred.succeed(isOpened, undefined), Effect.sleep("2 seconds")) : Effect.void)) }),
  );
  expect(seen).toMatchObject({ deletion: { result: "erased" }, answer: { _tag: "RecordingOver", ended: { reason: "The recording was deleted." } }, effects: 0 });
}, 120_000);

const websiteOrigin = `http://127.0.0.1:${fixedPorts.origin}`;

type Answer = (forward: () => Promise<Response>) => Response | Promise<Response>;

interface Website {
  readonly answers: (answer: Answer | undefined) => void;
  readonly questions: () => number;
  readonly seen: () => ReadonlyArray<string>;
}

const notesPage = `<!doctype html><html lang="en"><head><title>Notes</title></head><body><h1 id="who">nobody</h1><button id="send">Send</button><script>
fetch("/open/stations").then((reply) => reply.json()).then(({ viewer }) => { document.querySelector("#who").textContent = "Private notes of " + viewer; });
document.querySelector("#send").addEventListener("click", () => fetch("/own/send", { method: "POST" }));
</script></body></html>`;

const ownWebsite = (upstream: string) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const front = frontOver(upstream);
      const over = Promise.withResolvers<void>();
      const seen: Array<string> = [];
      let answer: Answer | undefined;
      let questions = 0;
      let cookie = "";
      const own: Rule = {
        matches: (_, { pathname }, headers) => {
          cookie = headers.get("cookie") ?? "";
          return pathname.startsWith("/own/");
        },
        answer: async (_, { pathname }) => {
          const { viewer } = (await (await fetch(`${upstream}/open/stations`, { headers: { cookie } })).json()) as { readonly viewer: string };
          seen.push(`${pathname} as ${viewer}`);
          return pathname === "/own/send" ? Response.json({ sent: true }) : new Response(notesPage, { headers: { "content-type": "text/html" } });
        },
      };
      const session: Rule = {
        matches: (method, { pathname }) => method === "GET" && pathname === "/session",
        answer: (forward) => {
          questions += 1;
          return answer === undefined ? forward() : answer(forward);
        },
      };
      const ruled = front.during(own, () => front.during(session, () => over.promise));
      const website: Website = { answers: (next) => void (answer = next), questions: () => questions, seen: () => [...seen] };
      return { website, stop: async () => { over.resolve(); await ruled; await front.stop(); } };
    }),
    ({ stop }) => Effect.promise(stop),
  ).pipe(Effect.map(({ website }) => website));

interface Recorded {
  readonly website: Website;
  readonly started: ReadonlyArray<Generation>;
  readonly kept: (account: string) => Effect.Effect<string, unknown, Services>;
}

const onOwnWebsite = <A, E>(use: (world: Recorded) => Effect.Effect<A, E, Services>) => {
  const opened: Array<string> = [];
  const kept = (account: string) =>
    Effect.gen(function* () {
      const { captures } = yield* Effect.flatMap(Mirror, ({ ensure }) => ensure);
      return JSON.stringify(yield* Effect.forEach(opened, (capture) => captures.read({ _tag: "Account", account }, capture)));
    });
  return inEngine(
    ({ site, started }) => Effect.flatMap(ownWebsite(site.origin), (website) => use({ website, started, kept })).pipe(Effect.scoped),
    (store) => ({ ...store, openIn: (...given) => Effect.tap(store.openIn(...given), (capture) => Effect.sync(() => void opened.push(capture.id))) }),
    { ...fixedPorts, origin: 0 },
  );
};

const recordedIn = (account: string) =>
  Effect.gen(function* () {
    const { start, act, show, end } = yield* Authoring;
    const id = yield* start(assistant, { account, address: `${websiteOrigin}/`, tasks: [] });
    const answers: Array<string> = [];
    let after = id;
    const step = (input: (after: string) => AuthorInput) =>
      Effect.map(Effect.result(Effect.suspend(() => act(assistant, id, input(after)))), (answer) => {
        answers.push(JSON.stringify(Result.isSuccess(answer) ? answer.success : answer.failure));
        if (Result.isSuccess(answer)) {
          if ("after" in input(after)) after = answer.success.id;
          return { said: answer.success.outcome as string, standing: answer.success.standing };
        }
        const { failure } = answer;
        return failure._tag === "AuthorFailure" ? { said: failure.cause._tag as string, next: failure.next.kind as string } : { said: failure._tag as string };
      });
    return {
      answers,
      opens: step((after) => ({ action: "navigate", after, address: `${websiteOrigin}/own/notes` })),
      sends: step((after) => ({ action: "click", after, target: { role: "button", name: "Send" } })),
      looks: step(() => ({ action: "snapshot" })),
      show: show(assistant, id),
      end: end(assistant, id),
    };
  });

const inWindow = (started: ReadonlyArray<Generation>, expression: string) => Effect.andThen(Effect.suspend(() => inPageOf(started.at(-1), expression)), Effect.suspend(() => closesWindow(started.at(-1))));

const unclear = { said: "AccountIdentityUnverified", next: "navigate" };

const noPage = { said: "SessionUnavailable", next: "navigate" };

const inAnotherForm: Answer = () => Response.json({ notice: "maintenance" });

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
            const account = isMarked ? yield* signedOutAccount(websiteOrigin) : (yield* connectedAccount(websiteOrigin)).account;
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
        const { account } = yield* connectedAccount(websiteOrigin);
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
        const { account } = yield* connectedAccount(websiteOrigin);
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
        const { account } = yield* connectedAccount(websiteOrigin);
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
        const { account } = yield* connectedAccount(websiteOrigin);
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
        const { account } = yield* connectedAccount(websiteOrigin);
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

const lowered = (account: string) =>
  Effect.gen(function* () {
    const { access, save } = yield* Profiles;
    const services = yield* Effect.context<Accounts | PlatformTools>();
    const { grant, revision } = yield* access(stdio("default"));
    yield* save({ grant: { ...grant, entries: [{ kind: "account", account, integration, level: "read", exceptions: [] }] }, expectedRevision: revision, edit: { accepted: [], removed: [] } }, Effect.provideContext(inventory, services));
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
            const { account } = yield* connectedAccount(site.origin);
            const authoring = yield* Authoring;
            const id = yield* authoring.start(assistant, { account, address: `${site.origin}/`, tasks: [] });
            const running = yield* Effect.forkChild(Effect.result(authoring.act(assistant, id, { action: "navigate", after: id, address: `${site.origin}/next` })));
            yield* Effect.sleep(after);
            yield* cut(account, running);
            yield* Effect.exit(Fiber.join(running));
            yield* Effect.exit(authoring.end(assistant, id));
            yield* Effect.sleep("1500 millis");
            const left = Effect.sync(() => started.filter(({ pid }) => alive(pid)).length);
            return yield* Effect.repeat(left, { until: (count) => count === 0, schedule: Schedule.max([Schedule.spaced("250 millis"), Schedule.recurs(40)]) });
          }),
        );
        expect(seen).toBe(0);
      }, 60_000);
});
