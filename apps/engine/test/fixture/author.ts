import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, readdirSync } from "node:fs";
import path from "node:path";
import type { AuthorInput } from "@ownmcp.dev/contracts/authoring";
import { firstConnection } from "@ownmcp.dev/core/account";
import { profileOf, scopeOf } from "@ownmcp.dev/core/grant";
import { Cause, Context, Effect, Exit, Layer, Logger, Result } from "effect";
import { Reactivity } from "effect/reactivity";
import { FixtureSite, fixedPorts, layerWith } from "../../../../fixtures/site/site.ts";
import type { Generation } from "../../../../packages/browser/supervisor.ts";
import type { RecordingSummary } from "../../../../packages/mirror/capture.ts";
import { every, makeKeys } from "../../../../packages/browser/test/author.ts";
import { removeOnceReleased } from "../../../../packages/browser/test/removal.ts";
import { chainOf, withStore } from "../../../../packages/core/test/author-chain.ts";
import { fencedBy, grantedFor, principal, session } from "../../../../packages/core/test/dispatch.ts";
import { Carrier } from "../../../../packages/mirror/carrier.ts";
import { Credentials } from "../../../../packages/mirror/credential.ts";
import { carrier } from "../../../../packages/mirror/test/support.ts";
import { AccountRegistry, unreadRegistry } from "../../src/accounts.ts";
import { type Author, type AuthorParts, makeAuthor, type Recognized, toolOf } from "../../src/author.ts";
import { AccountLease } from "../../src/dispatch.ts";
import type { Instrument } from "../../src/lease.ts";
import type { Ended } from "../../src/recordings.ts";
import { chromeEnrolment, enrolled, fixtureRecipe, fixtureRecipes, sourceWith } from "../platform-engine.ts";
import { capturesAt, closesWindow, inPageOf, signedInAs, temporary } from "./recording.ts";

const roots: Array<string> = [];

afterEach(async () => {
  for (const root of roots.splice(0)) await removeOnceReleased(root);
});

const rooted = () => {
  const root = temporary("ownmcp-author-");
  roots.push(root);
  return root;
};

const account = "a";

const another = Result.getOrThrow(profileOf("profile-2"));

type Profile = typeof another;

const siteAccount = (host: string) => `website:${host}`;

const rightsOf = (assistant: Profile, held: string) => {
  const given = grantedFor(Object.fromEntries([...every].map((action) => [toolOf(action), "write" as const])));
  return { ...given, principal: assistant, grant: { ...given.grant, principal: { entry: "stdio" as const, profile: assistant.profile } }, accounts: [{ kind: "account" as const, account: held, integration: "fixture" }] };
};

interface More {
  readonly signedOut?: boolean;
  readonly origins?: (site: FixtureSite["Service"]) => ReadonlyArray<string>;
  readonly onceAsked?: (chrome: Generation | undefined) => Effect.Effect<unknown>;
}

const recording = (more: More = {}) =>
  Effect.gen(function* () {
    const site = yield* FixtureSite;
    const root = rooted();
    const started: Array<Generation> = [];
    const instrument: Instrument = (_, chrome) => Effect.as(Effect.sync(() => started.push(chrome)), chrome);
    const one = enrolled(account);
    const known = Effect.sync(() => [{ account, integration: one.integration, number: 1, placement: "device" as const, held: { ...firstConnection, signedOut: more.signedOut === true } }]);
    const { enrolment } = chromeEnrolment(root, sourceWith([one]), instrument, fixtureRecipes, () => Effect.void);
    const lease = Context.get(yield* Layer.build(Layer.provide(enrolment, Layer.succeed(AccountRegistry)({ ...unreadRegistry, known }))), AccountLease);
    return { site, root, started, lease };
  });

interface Started {
  readonly act: (input: AuthorInput) => Effect.Effect<Record<string, unknown>>;
  readonly id: string;
  readonly show: Effect.Effect<{ readonly address: string }, unknown>;
  readonly end: Effect.Effect<Ended, unknown>;
}

interface Given {
  readonly site: FixtureSite["Service"];
  readonly root: string;
  readonly started: ReadonlyArray<Generation>;
  readonly begin: (place: { readonly account?: string; readonly address: string; readonly assistant?: Profile }) => Effect.Effect<Started, unknown>;
  readonly steps: ReadonlyArray<string>;
  readonly kept: Effect.Effect<ReadonlyArray<RecordingSummary>, unknown>;
  readonly captured: Effect.Effect<ReadonlyArray<string>, unknown>;
  readonly journalReopened: Effect.Effect<unknown, unknown>;
}

const inEngine = <A, E>(use: (given: Given) => Effect.Effect<A, E>, more: More = {}) =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const { site, root, started, lease } = yield* recording(more);
        return yield* withStore(
          path.join(root, "journal.db"),
          (journal) =>
            Effect.gen(function* () {
              const captures = yield* capturesAt(root);
              const owner = { _tag: "Account", account } as const;
              const opened: Array<string> = [];
              const steps: Array<string> = [];
              const parts: AuthorParts<unknown> = {
                sessions: {
                  open: ({ account, scope }) => journal.openSession({ account, scope }),
                  end: (owner, id) => journal.endSession(owner, id),
                },
                store: {
                  ...captures,
                  openIn: (held, id, opening) => Effect.tap(captures.openIn(held, id, opening), (capture) => Effect.sync(() => opened.push(capture.id))),
                  step: (held, id, told) => Effect.andThen(captures.step(held, id, told), Effect.sync(() => void steps.push(`${told.step}: ${told.answer}`))),
                  asked: (held, id, page) => Effect.andThen(captures.asked(held, id, page), Effect.sync(() => void steps.push(`asked at ${page.origin}`))),
                },
                lease,
                accounts: Effect.sync(() => (more.origins === undefined ? [] : [{ account, origins: new Set(more.origins(site)) }])),
                websiteAccount: (host) => Effect.succeed(siteAccount(host)),
                named: Effect.succeed(new Set([site.origin, site.secondOrigin])),
                recognized: (_, answers) =>
                  Effect.map(more.onceAsked?.(started.at(-1)) ?? Effect.void, (): Recognized => {
                    const report = answers.get(site.origin)?.report;
                    return { _tag: report?._tag === "Subject" && report.subject !== account ? "Other" : "Clear" };
                  }),
                offered: every,
                isOpen: (held, id) => journal.isSessionOpen(held, id),
                cools: (held, cooldown) => journal.coolDown(held, site.origin, cooldown),
              };
              const author = yield* makeAuthor(parts);
              const begin: Given["begin"] = ({ account: signedIn, address, assistant = principal }) =>
                Effect.gen(function* () {
                  const held = signedIn ?? siteAccount(new URL(address).host);
                  const scope = scopeOf(assistant);
                  const chain = yield* chainOf(journal, { ...session, account: held, scope, authorities: fencedBy(Effect.succeed(rightsOf(assistant, held))) });
                  const as: Author = { scope, rightsIn: () => Effect.succeed({ chain, allows: Effect.succeed(true) }), sees: () => Effect.succeed(true), waits: () => Effect.undefined };
                  const id = yield* author.start({ author: as, ...(signedIn === undefined ? {} : { account: signedIn }), address, tasks: ["Save a note"] });
                  return {
                    id,
                    act: (input) => Effect.map(Effect.result(author.act(scope, id, input)), (answer): Record<string, unknown> => (Result.isSuccess(answer) ? { ...answer.success } : { ...answer.failure })),
                    show: author.show(scope, id),
                    end: author.end(scope, id),
                  };
                });
              return yield* use({
                site,
                root,
                started,
                begin,
                steps,
                kept: captures.recordings(owner),
                journalReopened: journal.recover,
                captured: Effect.map(Effect.forEach(opened, (capture) => captures.read(owner, capture)), (kept) => kept.flatMap((entries) => (entries ?? []).map(({ detail }) => JSON.stringify(detail)))),
              });
            }).pipe(Effect.provideService(Credentials, makeKeys().service), Effect.provideService(Carrier, carrier), Effect.provide(Reactivity.layer)),
          { generation: "fresh" },
        );
      }),
    ).pipe(Effect.provide(Layer.merge(layerWith({ ports: fixedPorts }), Logger.layer([])))),
  );

const authored = <A, E>(use: (given: Given & Started) => Effect.Effect<A, E>, more: More = {}) =>
  inEngine((given) => Effect.flatMap(given.begin({ account, address: `${given.site.origin}/` }), (begun) => use({ ...given, ...begun })), { origins: ({ origin }) => [origin], ...more });

const idOf = (answer: Record<string, unknown>) => String(answer["id"]);

const seenIn = ({ outcome, cause, standing, address, closed, line, next }: Record<string, unknown>) => ({
  ...(outcome === undefined ? { cause: (cause as { readonly _tag: string })._tag, next: (next as { readonly kind: string }).kind } : { outcome }),
  ...(standing === undefined ? {} : { standing }),
  ...(address === undefined ? {} : { at: new URL(String(address)).pathname }),
  ...(closed === undefined ? {} : { closed: (closed as ReadonlyArray<string>).map((each) => new URL(each).pathname) }),
  line,
});

describe("a recording of an account", () => {
  test("opens, types, clicks and follows a link in one tab, records each page once, keeps its tab when an address is closed, and names the text that is gone", async () => {
    const seen = await authored(({ site, id, act, end, captured, kept }) =>
      Effect.gen(function* () {
        const before = (yield* site.count("page")).requests;
        const early = yield* act({ action: "click", after: id, target: { role: "button", name: "Save" } });
        const opened = yield* act({ action: "navigate", after: id, address: `${site.origin}/controls` });
        const typed = yield* act({ action: "type", after: idOf(opened), target: { role: "textbox", name: "Note" }, text: "Tamsin" });
        const saved = yield* act({ action: "click", after: idOf(typed), target: { role: "button", name: "Save" } });
        const closed = yield* act({ action: "navigate", after: idOf(saved), address: `${site.secondOrigin}/landing` });
        const followed = yield* act({ action: "click", after: idOf(saved), target: { role: "link", name: "Next" } });
        const pages = (yield* site.count("page")).requests - before;
        const ended = yield* end;
        const requests = (yield* captured).filter((entry) => entry.includes("/controls/saved")).length;
        return { answers: [early, opened, typed, saved, closed, followed].map(seenIn), pages, recorded: requests > 0, second: yield* site.secondOriginRequests, effects: (yield* site.count("saved")).effects, ended, kept: yield* kept };
      }),
    );
    expect(seen).toEqual({
      answers: [
        { cause: "SessionUnavailable", next: "navigate", line: 1 },
        { outcome: "navigated", standing: "signedOut", at: "/controls", line: 4 },
        { outcome: "delivered", standing: "signedOut", at: "/controls", line: 5 },
        { outcome: "delivered", standing: "signedOut", at: "/controls", line: 6 },
        { cause: "OriginDenied", next: "correct_input", standing: "signedOut", at: "/controls", closed: ["/landing"], line: 7 },
        { outcome: "delivered", standing: "signedOut", at: "/next", line: 8 },
      ],
      pages: 3,
      recorded: true,
      second: 0,
      effects: 1,
      ended: { state: "done", reason: "Task done.", at: expect.any(Number), last: { id: expect.any(String), action: expect.stringContaining("click link"), at: expect.any(Number), answer: "delivered" }, lost: "Text that was typed and not sent is gone." },
      kept: [{ id: expect.any(String), profile: scopeOf(principal), website: expect.stringMatching(/^127\.0\.0\.1:\d+$/u), tasks: ["Save a note"], state: "done", reason: "Task done.", unsent: true, opened: expect.any(Number), ended: expect.any(Number), last: { at: expect.any(Number), action: "click", target: "Next", step: expect.stringContaining("click link"), answer: "delivered" }, captures: 4, asked: Array.from({ length: 2 }, () => ({ at: expect.any(Number), origin: expect.any(String) })), entries: expect.any(Number), bytes: expect.any(Number) }],
    });
  }, 120_000);

  test("goes on in a new tab after Chrome is gone, and in another one for another origin that it may open", async () => {
    const seen = await authored(
      ({ site, started, id, act, end }) =>
        Effect.gen(function* () {
          const first = yield* act({ action: "navigate", after: id, address: `${site.origin}/home` });
          process.kill(started[0]?.pid ?? 0, "SIGKILL");
          yield* Effect.sleep("1 second");
          const gone = yield* act({ action: "click", after: idOf(first), target: { role: "link", name: "Next" } });
          const again = yield* act({ action: "navigate", after: idOf(first), address: `${site.origin}/next` });
          const other = yield* act({ action: "navigate", after: idOf(again), address: `${site.secondOrigin}/landing` });
          const replayed = yield* act({ action: "navigate", after: idOf(first), address: `${site.origin}/next` });
          const still = yield* act({ action: "snapshot" });
          yield* end;
          return { answers: [first, gone, again, other, still].map(seenIn).map(({ line: _, standing: __, ...rest }) => rest), isReplayed: idOf(replayed) === idOf(again), starts: started.length };
        }),
      { origins: ({ origin, secondOrigin }) => [origin, secondOrigin] },
    );
    expect(seen).toEqual({
      answers: [{ outcome: "navigated", at: "/home" }, { cause: "SessionUnavailable", next: "navigate" }, { outcome: "navigated", at: "/next" }, { outcome: "navigated", at: "/landing" }, { outcome: "observed", at: "/landing" }],
      isReplayed: true,
      starts: 2,
    });
  }, 120_000);

  test("says that it is over once the journal opened again, and the next one of its account starts", async () => {
    const seen = await authored(({ site, id, act, begin, journalReopened }) =>
      Effect.gen(function* () {
        const first = yield* act({ action: "navigate", after: id, address: `${site.origin}/home` });
        yield* journalReopened;
        const before = (yield* site.count("page")).requests;
        const over = yield* act({ action: "click", after: idOf(first), target: { role: "link", name: "Next" } });
        const pages = (yield* site.count("page")).requests - before;
        const again = yield* begin({ account, address: `${site.origin}/` });
        const next = yield* again.act({ action: "navigate", after: again.id, address: `${site.origin}/next` });
        yield* again.end;
        return { over: over["cause"], next: over["next"], pages, again: next["outcome"] };
      }),
    );
    expect(seen).toEqual({ over: { _tag: "SessionEnded" }, next: { kind: "open_session" }, pages: 0, again: "navigated" });
  }, 120_000);

  for (const person of ["a", "b"] as const)
    test(`lets the person sign in at its address while the account is marked as signed out, and ${person === account ? "goes on" : "refuses another person"}: ${person}`, async () => {
      const seen = await authored(
        ({ site, started, steps, id, act, show, end }) =>
          Effect.gen(function* () {
            const loads = Effect.map(site.count("page"), ({ requests }) => requests);
            const begun = yield* loads;
            const first = yield* act({ action: "navigate", after: id, address: `${site.origin}/home` });
            const before = yield* loads;
            yield* show;
            const during = yield* act({ action: "snapshot" });
            const early = yield* act({ action: "navigate", after: idOf(first), address: `${site.origin}/next` });
            yield* signsIn(started.at(-1), person);
            const signedIn = yield* loads;
            const next = yield* act({ action: "navigate", after: idOf(first), address: `${site.origin}/next` });
            const asked = yield* loads;
            const last = yield* act({ action: "navigate", after: person === account ? idOf(next) : idOf(first), address: `${site.origin}/home` });
            const pages = [before - begun, asked - signedIn, (yield* loads) - asked];
            yield* end;
            return { answers: [first, during, early, next, last].map(seenIn), asked: [first, early, next, last].map(({ asked }) => (Array.isArray(asked) ? asked.length : 0)), pages, steps: steps.map((step) => [...fixtureRecipe.origins.keys()].reduce((told, origin, at) => told.replaceAll(origin, at === 0 ? "first" : "second"), step)) };
          }),
        { signedOut: true },
      );
      expect(seen).toEqual({
        answers: [
          { outcome: "navigated", standing: "signedOut", at: "/home", line: 3 },
          { cause: "SessionUnavailable", next: "navigate", line: 4 },
          { cause: "SessionUnavailable", next: "ask_the_user", line: 5 },
          ...(person === account
            ? [{ outcome: "navigated", standing: "signedIn", at: "/next", line: 8 }, { outcome: "navigated", standing: "signedIn", at: "/home", line: 9 }]
            : [8, 9].map((line) => ({ cause: "SessionChanged", next: "sign_in_again", line }))),
        ],
        asked: [2, 0, 2, 0],
        pages: person === account ? [2, 2, 1] : [2, 1, 0],
        steps: [
          "asked at first",
          "asked at second",
          "navigate first/home: navigated",
          "snapshot: SessionUnavailable",
          "navigate first/next: SessionUnavailable",
          "asked at first",
          "asked at second",
          ...["navigate first/next", "navigate first/home"].map((step) => `${step}: ${person === account ? "navigated" : "SessionChanged"}`),
        ],
      });
    }, 120_000);
});

const killed = (chrome: Generation | undefined) => Effect.andThen(Effect.sync(() => process.kill(chrome?.pid ?? 0, "SIGKILL")), Effect.exit(chrome?.ended ?? Effect.void));

describe("a Chrome that ends around the sign-in window of a recording", () => {
  const linked = "q7Zt4KxV9mRb2LwP8sYd";

  test("leaves the recording going when it was the window, and its answer and its record hide the code in the address", async () => {
    const seen = await authored(
      ({ site, started, id, act, show, end, kept }) =>
        Effect.gen(function* () {
          const first = yield* act({ action: "navigate", after: id, address: `${site.origin}/home?code=${linked}` });
          yield* act({ action: "wait", target: { role: "link", name: `Sign in with ${linked}` }, upTo: 1 });
          const last = (yield* kept)[0]?.last;
          const shown = yield* show;
          yield* killed(started.at(-1));
          const next = yield* act({ action: "navigate", after: idOf(first), address: `${site.origin}/next` });
          yield* end;
          return { next: seenIn(next), isMasked: shown.address === first["address"] && !shown.address.includes(linked), target: last?.target };
        }),
      { signedOut: true },
    );
    expect(seen).toEqual({ next: { outcome: "navigated", standing: "signedOut", at: "/next", line: 7 }, isMasked: true, target: expect.stringMatching(new RegExp(`^Sign in with (?!${linked})`, "u")) });
  }, 120_000);

  test("fails the page that waited for the question who is signed in, and the next one opens in a new Chrome", async () => {
    let kills = 0;
    const seen = await authored(
      ({ site, started, id, act, show, end }) =>
        Effect.gen(function* () {
          const first = yield* act({ action: "navigate", after: id, address: `${site.origin}/home` });
          yield* show;
          yield* signsIn(started.at(-1), account);
          kills = 1;
          const before = started.length;
          const gone = yield* act({ action: "navigate", after: idOf(first), address: `${site.origin}/next` });
          const again = yield* act({ action: "navigate", after: idOf(first), address: `${site.origin}/next` });
          yield* end;
          return { answers: [gone, again].map(seenIn), starts: started.length - before };
        }),
      { signedOut: true, onceAsked: (chrome) => Effect.suspend(() => (kills-- > 0 ? killed(chrome) : Effect.void)) },
    );
    expect(seen).toEqual({ answers: [{ cause: "SessionUnavailable", next: "navigate", line: 6 }, { outcome: "navigated", standing: "signedIn", at: "/next", line: 7 }], starts: 2 });
  }, 120_000);
});

const signsIn = (window: Generation | undefined, person: string) => Effect.andThen(inPageOf(window, signedInAs(person)), closesWindow(window));

const profilesIn = (root: string) => (existsSync(path.join(root, "browser")) ? readdirSync(path.join(root, "browser")).filter((name) => Buffer.from(name, "hex").toString("utf8").startsWith("site-")).length : 0);

const refusalOf = (begun: Effect.Effect<unknown, unknown>) => Effect.map(Effect.exit(begun), (exit) => (Exit.isFailure(exit) ? Cause.squash(exit.cause) : "started"));

const inTheClear = ({ outcome, cause, address, closed }: Record<string, unknown>) => seenIn({ outcome, cause, address, closed, next: { kind: "" } });

describe("a recording of a website without an account", () => {
  test("opens every website while nobody signed in, starts empty each time, and leaves no profile", async () => {
    const seen = await inEngine(({ site, root, begin }) =>
      Effect.gen(function* () {
        const one = yield* begin({ address: `${site.origin}/home` });
        const first = yield* one.act({ action: "navigate", after: one.id, address: `${site.origin}/home` });
        const other = yield* one.act({ action: "navigate", after: idOf(first), address: `${site.secondOrigin}/landing` });
        const during = profilesIn(root);
        yield* one.end;
        return { answers: [first, other].map(inTheClear), standing: first["standing"], profiles: [during, profilesIn(root)] };
      }),
    );
    expect(seen).toEqual({ answers: [{ outcome: "navigated", at: "/home", line: undefined }, { outcome: "navigated", at: "/landing", line: undefined }], standing: "none", profiles: [1, 0] });
  }, 120_000);

  test("keeps the sign-in of the person for the next recording of the same assistant alone, and opens only that website from then on", async () => {
    const seen = await inEngine(({ site, root, started, begin }) =>
      Effect.gen(function* () {
        const one = yield* begin({ address: `${site.origin}/home` });
        const first = yield* one.act({ action: "navigate", after: one.id, address: `${site.secondOrigin}/landing` });
        yield* one.show;
        yield* signsIn(started.at(-1), "a");
        const closed = yield* one.act({ action: "navigate", after: idOf(first), address: `${site.secondOrigin}/landing` });
        yield* one.end;
        const again = yield* begin({ address: `${site.origin}/home` });
        const stranger = yield* begin({ address: `${site.origin}/home`, assistant: another });
        const mine = yield* again.act({ action: "navigate", after: again.id, address: `${site.origin}/home` });
        const still = yield* again.act({ action: "navigate", after: idOf(mine), address: `${site.secondOrigin}/landing` });
        const theirs = yield* stranger.act({ action: "navigate", after: stranger.id, address: `${site.secondOrigin}/landing` });
        yield* again.end;
        yield* stranger.end;
        return { answers: [first, closed, mine, still, theirs].map(inTheClear), profiles: profilesIn(root) };
      }),
    );
    expect(seen).toEqual({
      answers: [
        { outcome: "navigated", at: "/landing", line: undefined },
        { cause: "OriginDenied", next: "", closed: ["/landing"], line: undefined },
        { outcome: "navigated", at: "/home", line: undefined },
        { cause: "OriginDenied", next: "", at: "/home", closed: ["/landing"], line: undefined },
        { outcome: "navigated", at: "/landing", line: undefined },
      ],
      profiles: 1,
    });
  }, 180_000);

  test("closes a website as soon as the person has an account there, also in the middle of a recording", async () => {
    let isConnected = false;
    const seen = await inEngine(
      ({ site, begin }) =>
        Effect.gen(function* () {
          const { id, act, end } = yield* begin({ address: `${site.origin}/home` });
          const before = yield* act({ action: "navigate", after: id, address: `${site.secondOrigin}/landing` });
          isConnected = true;
          const still = yield* act({ action: "snapshot" });
          const after = yield* act({ action: "navigate", after: idOf(before), address: `${site.secondOrigin}/landing` });
          yield* end;
          return [before["outcome"], still["cause"], after["cause"]];
        }),
      { origins: ({ secondOrigin }) => (isConnected ? [secondOrigin] : []) },
    );
    expect(seen).toEqual(["navigated", { _tag: "OriginDenied" }, { _tag: "OriginDenied" }]);
  }, 120_000);

  test("names the account of the person at its website, and keeps that website closed after a redirect", async () => {
    const seen = await inEngine(
      ({ site, begin }) =>
        Effect.gen(function* () {
          const atAccount = yield* refusalOf(begin({ address: `${site.secondOrigin}/landing` }));
          const elsewhere = yield* refusalOf(begin({ account, address: `${site.origin}/home` }));
          const free = yield* begin({ address: `${site.origin}/home` });
          const sent = yield* free.act({ action: "navigate", after: free.id, address: `${site.origin}/redirect/chain` });
          const asked = yield* free.act({ action: "navigate", after: free.id, address: `${site.secondOrigin}/landing` });
          yield* free.end;
          return { refusals: [atAccount, elsewhere], closed: [sent, asked].map(({ closed }) => closed), second: yield* site.secondOriginRequests, origins: [site.origin, site.secondOrigin] };
        }),
      { origins: ({ secondOrigin }) => [secondOrigin] },
    );
    const [origin, second] = seen.origins;
    expect(seen).toMatchObject({ refusals: [{ _tag: "AccountNeeded", accounts: [account] }, { _tag: "AddressClosed", address: `${origin}/home` }], closed: [[`${second}/landing`], [`${second}/landing`]], second: 0 });
  }, 120_000);
});
