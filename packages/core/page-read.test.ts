import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { errorMeta, toToolResult } from "@ownmcp.dev/contracts/errors";
import { Effect, Equal, Fiber, Layer, Option, Result, type Schema } from "effect";
import { TestClock } from "effect/testing";
import { Digest } from "effect/crypto";
import { type Edit, people, written } from "../format/test/people.ts";
import { makeDispatcher, settingsOf } from "./dispatcher.ts";
import { AccountMarked, type Executor, ExecutorLease, fixedLease, type PageVisited, ReplyLost, type SessionReply, SessionUnavailable } from "./executor.ts";
import type { Journal } from "./journal.ts";
import type { Session } from "./kernel.ts";
import { answerOf, fenceOf, type Held, MirrorAnswers } from "./mirror-answers.ts";
import { compileRecipe, type RecipeContext } from "./recipe.ts";
import { layerZones } from "./schedule.ts";
import { always, fencedBy, grantedFor, session } from "./test/dispatch.ts";
import { advance, budgetOf, runAt, withJournal, writeOf } from "./test/journal-store.ts";

type Json = Schema.Json;

const { operations, tools, limits } = written();
const picked = (from: object, ...names: ReadonlyArray<string>) => Object.fromEntries(Object.entries(from).filter(([name]) => names.includes(name)));
const { changes: _changes, weekly: _weekly, ...classes } = limits.classes;
const context: RecipeContext = { account: session.account, device: "d", generation: 1, subject: "m-0" };

const compiledWith = (...edits: ReadonlyArray<Edit>) =>
  Result.getOrThrow(compileRecipe(people([["operations"], picked(operations, "me", "member")], [["tools"], picked(tools, "get_me", "get_person")], [["presses"], undefined], [["limits", "classes"], classes], ...edits), context));

const memory = () => {
  const held = new Map<string, Held>();
  const at = (...names: ReadonlyArray<string>) => JSON.stringify(names);
  return MirrorAnswers.of({
    get: (account, entity, key) => Effect.sync(() => Option.flatMap(Option.fromUndefinedOr(held.get(at(account, entity, key))), answerOf)),
    update: (account, entity, key, next) => Effect.sync(() => void held.set(at(account, entity, key), next(Option.fromUndefinedOr(held.get(at(account, entity, key)))))),
  });
};

type Seen = PageVisited | "lost" | "gone" | "hangs";

const pageOf = (url: string): PageVisited => {
  const { pathname } = new URL(url);
  return { kind: "read", page: { landing: pathname, fields: { name: "Pat Ray" }, entries: 0, regions: { main: { text: `Text of ${pathname}`, links: [] }, similar: { text: "Lee Kim", links: [] } } } };
};

const browserWith = (seenAt: (url: string) => Seen = pageOf, closing: Effect.Effect<void, SessionUnavailable> = Effect.void, turn: Effect.Effect<void, ReplyLost> = Effect.void) => {
  const log: string[] = [];
  const noted = (what: string) => Effect.sync(() => void log.push(what));
  const executor: Executor = {
    prepare: () => Effect.void,
    write: () => Effect.die("no write belongs to these calls"),
    read: ({ url }) => Effect.as(noted(new URL(url).pathname), { status: 200, headers: {}, body: JSON.stringify({ id: "m-0", handle: "pat" }) } satisfies SessionReply),
    visits: (_call, walk) =>
      Effect.gen(function* () {
        yield* Effect.andThen(noted("check"), turn);
        const walked = yield* walk(({ url, operation, account }) =>
          Effect.andThen(
            noted(new URL(url).pathname),
            Effect.suspend((): Effect.Effect<PageVisited, ReplyLost | SessionUnavailable> => {
              const seen = seenAt(url);
              if (seen === "hangs") return Effect.never;
              if (seen === "lost") return Effect.fail(new ReplyLost({ operation }));
              return seen === "gone" ? Effect.fail(new SessionUnavailable({ account })) : Effect.succeed(seen);
            }),
          ),
        );
        yield* Effect.andThen(noted("check"), closing);
        return walked;
      }),
  };
  const reached = (steps: number): Effect.Effect<void> => Effect.suspend(() => (log.length >= steps ? Effect.void : Effect.andThen(TestClock.withLive(Effect.sleep(1)), reached(steps))));
  return { executor, reached, taken: () => log.splice(0) };
};

type Browser = ReturnType<typeof browserWith>;
type Call = (tool: string, input?: Json) => Effect.Effect<Json>;

const shownOf = (result: Result.Result<Json, Parameters<typeof toToolResult>[0]>): Json => (Result.isSuccess(result) ? result.success : { error: toToolResult(result.failure)._meta[errorMeta].class });

const readable = grantedFor({ get_me: "read", get_person: "read", get_job: "read" });

const over = async <A>(browser: Browser, use: (call: Call, journal: Journal) => Effect.Effect<A, unknown>, edits: ReadonlyArray<Edit> = [], unmarked: NonNullable<Session["unmarked"]> = Effect.void, rights = () => readable) => {
  const directory = await mkdtemp(path.join(tmpdir(), "ownmcp-page-read-"));
  const compiled = compiledWith(...edits);
  try {
    return await runAt(
      withJournal(
        path.join(directory, "dispatch.sqlite"),
        (journal) =>
          Effect.gen(function* () {
            const authorities = fencedBy(Effect.sync(rights));
            const dispatcher = yield* makeDispatcher<never>(journal, settingsOf(compiled.limits, always), compiled.bindings, { ...session, authorities, unmarked });
            const call: Call = (tool, input = {}) => Effect.map(Effect.result(Effect.map(dispatcher.dispatch({ tool, input }), ({ value }) => value)), shownOf);
            return yield* use(call, journal);
          }).pipe(Effect.provideService(ExecutorLease, fixedLease(browser.executor)), Effect.provideService(MirrorAnswers, memory()), Effect.provide(Layer.mergeAll(Digest.layerWebCrypto, layerZones)), Effect.scoped),
        { generation: "fresh" },
      ),
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
};

const [overview, skills] = ["/in/pat/", "/in/pat/details/skills/"];
const every = ["overview", "similar", "skills"];
const region = (text: string, ageSeconds = 0) => ({ text, links: [], ageSeconds });
const unread = (...sections: ReadonlyArray<readonly [string, string]>) => sections.map(([section, reason]) => ({ section, reason }));

const names = ["a", "b", "c", "d", "e", "f", "g"];
const parts = (tool = "get_person") =>
  names.flatMap((name): ReadonlyArray<Edit> => [
    [["pages", `page_${name}`], { ...written().pages?.["overview"], path: `/in/{person}/${name}/` }],
    [["tools", tool, "task", "sections", name], { description: `Part ${name}.`, page: `page_${name}`, region: "main" }],
  ]);
const daily = (most: number): Edit => [["limits", "classes", "reads"], { window: "utcDay", recommended: most, maximum: most }];
const answering = (status: number, redirect?: string): PageVisited => ({ kind: "reply", reply: { status, headers: {}, body: "", ...(redirect === undefined ? {} : { redirect: `https://${redirect}` }) } });
const readIn = (answer: Json) => Object.keys((answer as { readonly sections?: object }).sections ?? {});

describe("a tool that reads sections", () => {
  test("reads the pages of a call between one check of the account and another, and a page once for two sections", async () => {
    const browser = browserWith();
    const answer = await over(browser, (call) => call("get_person", { person: "pat", sections: every }));
    expect({ answer, taken: browser.taken() }).toEqual({
      answer: { person: { id: "pat", name: "Pat Ray" }, sections: { overview: region(`Text of ${overview}`), similar: region("Lee Kim"), skills: region(`Text of ${skills}`) }, notRead: [] },
      taken: ["check", overview, skills, "check"],
    });
  });

  test("loads only the page that it has not stored, and opens none where it has all", async () => {
    const browser = browserWith();
    const seen = await over(browser, (call) =>
      Effect.gen(function* () {
        yield* call("get_person", { person: "pat" });
        yield* advance(5_000);
        const first = browser.taken();
        const more = yield* call("get_person", { person: "https://people.example/in/pat", sections: every });
        const second = browser.taken();
        yield* call("get_person", { person: "pat", sections: every });
        return { first, more, second, third: browser.taken() };
      }),
    );
    expect(seen).toEqual({
      first: ["check", overview, "check"],
      more: { person: { id: "pat", name: "Pat Ray" }, sections: { overview: region(`Text of ${overview}`, 5), similar: region("Lee Kim", 5), skills: region(`Text of ${skills}`) }, notRead: [] },
      second: ["check", skills, "check"],
      third: [],
    });
  });

  test("loads a page again that somebody changed while it was read", async () => {
    let changed: Effect.Effect<void> = Effect.void;
    const browser = browserWith(pageOf, Effect.void, Effect.suspend(() => changed));
    const loads = await over(browser, (call, journal) =>
      Effect.gen(function* () {
        changed = Effect.orDie(
          Effect.gen(function* () {
            changed = Effect.void;
            const { claim } = yield* journal.admit(budgetOf(), writeOf({ account: session.account, invalidates: [fenceOf("person", "pat")] }));
            yield* Effect.scoped(journal.handoff(claim.id, Effect.void));
            yield* journal.settle(claim.id, { outcome: "committed" }, "succeeded");
          }),
        );
        const counted = Effect.map(call("get_person", { person: "pat" }), () => browser.taken().filter((step) => step !== "check").length);
        return [yield* counted, yield* counted, yield* counted];
      }),
    );
    expect(loads).toEqual([1, 1, 0]);
  });

  test("gives a page that it has to an account that the site stopped, and opens none", async () => {
    let marked = false;
    const browser = browserWith();
    const seen = await over(
      browser,
      (call) =>
        Effect.gen(function* () {
          const first = yield* call("get_person", { person: "pat" });
          browser.taken();
          marked = true;
          return { same: Equal.equals(yield* call("get_person", { person: "pat" }), first), other: yield* call("get_person", { person: "kim" }), taken: browser.taken() };
        }),
      [],
      Effect.suspend(() => (marked ? Effect.fail(new AccountMarked({ account: session.account, mark: "AccountCheckpoint" })) : Effect.void)),
    );
    expect(seen).toEqual({ same: true, other: { error: "AccountCheckpoint" }, taken: [] });
  });

  test("names the pages after the sixth that it did not read", async () => {
    const answer = await over(browserWith(), (call) => call("get_person", { person: "pat", sections: names }), parts());
    expect(answer).toMatchObject({ notRead: unread(...every.map((section) => [section, "not_asked"] as const), ["g", "call_limit"]) });
  });

  test("renews with fresh only the pages of the call", async () => {
    const browser = browserWith();
    const taken = await over(browser, (call) =>
      Effect.gen(function* () {
        yield* call("get_person", { person: "pat", sections: every });
        browser.taken();
        yield* advance(1_000);
        yield* call("get_person", { person: "pat", sections: ["skills"], fresh: true });
        const fresh = browser.taken();
        yield* call("get_person", { person: "pat", sections: every });
        return { fresh, after: browser.taken() };
      }),
    );
    expect(taken).toEqual({ fresh: ["check", skills, "check"], after: [] });
  });

  const jobs: ReadonlyArray<Edit> = [
    [["entities", "job"], { schema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] }, key: "id", class: "cache", maxAge: 0 }],
    [["pages", "job"], { origin: "https://people.example", path: "/jobs/{job}/", input: { type: "object", properties: { job: { type: "string", minLength: 1 } }, required: ["job"] }, request: { slots: { job: { from: "input", field: "job" } } }, class: "reads", weight: 1, route: "page", cache: { maxAge: 3600, entity: "job", key: "job" }, page: { regions: { main: { select: "main", characters: 100 } }, fields: { title: "main h1" } } }],
    [["tools", "get_job"], { description: "Reads a job.", addresses: { job: "people.example/jobs/{id}" }, task: { kind: "sections", head: { as: "job", input: "job", name: "title" }, sections: { description: { description: "The text.", page: "job" } }, default: ["description"] } }],
  ];
  const kinds = [
    ["person", "get_person", ["pat", "https://people.example/in/pat/", "m-7"], []],
    ["job", "get_job", ["7", "https://people.example/jobs/7/"], jobs],
  ] as const;
  const pairs = kinds.flatMap(([kind, tool, forms, edits]) => forms.flatMap((read) => forms.map((changed) => [kind, read, changed, tool, edits] as const)));
  test.each(pairs)("loads a %s again that was read as %s and changed as %s, whatever came of the change", async (kind, given, target, tool, edits) => {
    const browser = browserWith((url) => pageOf(url.replace("/m-7/", "/pat/")));
    const loads = await over(
      browser,
      (call, journal) =>
        Effect.gen(function* () {
          const counted = Effect.map(call(tool, { [kind]: given }), () => browser.taken().filter((step) => step !== "check").length);
          const seen = [yield* counted];
          for (const outcome of ["committed", "maybe_committed"] as const) {
            const { claim } = yield* journal.admit(budgetOf(), writeOf({ account: session.account, intent: outcome, identity: outcome, invalidates: [fenceOf(kind, target)] }));
            yield* Effect.scoped(journal.handoff(claim.id, Effect.void));
            yield* journal.settle(claim.id, { outcome }, outcome === "committed" ? "succeeded" : "outcomeUnknown");
            yield* advance(1_000);
            seen.push(yield* counted);
          }
          return seen;
        }),
      edits,
    );
    expect(loads).toEqual([1, 1, 1]);
  });

  test("stores nothing where the account is another one at the end", async () => {
    let fails = true;
    const browser = browserWith(pageOf, Effect.suspend(() => (fails ? Effect.fail(new SessionUnavailable({ account: session.account })) : Effect.void)));
    const seen = await over(browser, (call) =>
      Effect.gen(function* () {
        const failed = yield* call("get_person", { person: "pat" });
        fails = false;
        browser.taken();
        yield* call("get_person", { person: "pat" });
        return { failed, again: browser.taken() };
      }),
    );
    expect(seen).toEqual({ failed: { error: "SessionUnavailable" }, again: ["check", overview, "check"] });
  });

  test.each(["lost", "gone"] as const)("gives the page that it has where the next one is %s", async (end) => {
    const answer = await over(browserWith((url) => (url.endsWith(skills) ? end : pageOf(url))), (call) => call("get_person", { person: "pat", sections: every }));
    expect(answer).toMatchObject({ sections: { overview: region(`Text of ${overview}`) }, notRead: unread(["skills", "time"]) });
  });

  test("names the reason of each page that it could not read, and is an error where it has none", async () => {
    const absent = await over(browserWith((url) => (url.endsWith(skills) ? { kind: "absent" } : { kind: "changed" })), (call) => call("get_person", { person: "pat", sections: every }));
    const none = await over(browserWith(() => "lost"), (call) => call("get_person", { person: "pat", sections: every }));
    expect({ absent, none }).toMatchObject({
      absent: { person: { id: "pat" }, sections: {}, notRead: unread(["overview", "page_changed"], ["similar", "page_changed"], ["skills", "not_on_page"]) },
      none: { error: "NetworkUnavailable" },
    });
  });

  test("says time for its pages where another call reads until it is too late, and they cost nothing", async () => {
    let busy = false;
    const browser = browserWith(pageOf, Effect.void, Effect.suspend(() => (busy ? Effect.fail(new ReplyLost({ operation: "overview" })) : Effect.void)));
    const seen = await over(
      browser,
      (call) =>
        Effect.gen(function* () {
          yield* call("get_person", { person: "pat" });
          busy = true;
          const late = [yield* call("get_person", { person: "pat", sections: every }), yield* call("get_person", { person: "lee" })];
          busy = false;
          return { late, later: yield* Effect.forEach(["lee", "kim"], (person) => call("get_person", { person })) };
        }),
      [[["limits", "classes", "reads"], { window: "utcDay", recommended: 2, maximum: 2 }]],
    );
    expect(seen).toMatchObject({
      late: [{ sections: { overview: region(`Text of ${overview}`), similar: region("Lee Kim") }, notRead: unread(["skills", "time"]) }, { error: "NetworkUnavailable" }],
      later: [{ sections: { overview: region("Text of /in/lee/") } }, { error: "RateLimited" }],
    });
  });

  test("leaves out the last page where the limit has room for one, and gives the stored one without any room", async () => {
    const browser = browserWith();
    const seen = await over(
      browser,
      (call) =>
        Effect.gen(function* () {
          const first = yield* call("get_person", { person: "pat", sections: every });
          const second = yield* call("get_person", { person: "pat", sections: every });
          return { first, second, third: yield* call("get_person", { person: "lee" }), taken: browser.taken() };
        }),
      [[["limits", "routes", "page", "perMinute"], 1]],
    );
    expect(seen).toMatchObject({
      first: { sections: { overview: region(`Text of ${overview}`) }, notRead: unread(["skills", "minute_limit"]) },
      second: { sections: { overview: region(`Text of ${overview}`) }, notRead: unread(["skills", "minute_limit"]) },
      third: { error: "RateLimited" },
      taken: ["check", overview, "check"],
    });
  });

  test("asks who is signed in first, and then takes the stored page of that person", async () => {
    const browser = browserWith();
    const seen = await over(browser, (call) =>
      Effect.gen(function* () {
        const plain = yield* call("get_me");
        const head = browser.taken();
        const first = yield* call("get_me", { sections: ["overview"] });
        const loaded = browser.taken();
        yield* call("get_me", { sections: ["overview"] });
        return { plain, head, first, loaded, again: browser.taken() };
      }),
    );
    expect(seen).toMatchObject({
      plain: { person: { handle: "pat" }, sections: {}, notRead: unread(["overview", "not_asked"]) },
      head: ["/api/me"],
      first: { sections: { overview: region(`Text of ${overview}`) } },
      loaded: ["/api/me", "check", overview, "check"],
      again: ["/api/me"],
    });
  });

  test("reads more than six pages from its store", async () => {
    const browser = browserWith();
    const answer = await over(
      browser,
      (call) =>
        Effect.gen(function* () {
          yield* call("get_person", { person: "pat", sections: names.slice(0, 6) });
          yield* advance(61_000);
          yield* call("get_person", { person: "pat", sections: ["g"] });
          browser.taken();
          return { sections: readIn(yield* call("get_person", { person: "pat", sections: names })), taken: browser.taken() };
        }),
      parts(),
    );
    expect(answer).toEqual({ sections: names, taken: [] });
  });

  test("gives the one place that is left to the page of the signed-in person that is not stored", async () => {
    const browser = browserWith();
    const answer = await over(
      browser,
      (call) =>
        Effect.gen(function* () {
          yield* call("get_me", { sections: ["overview"] });
          yield* advance(61_000);
          browser.taken();
          return { sections: readIn(yield* call("get_me", { sections: ["overview", "a"] })), taken: browser.taken() };
        }),
      [...parts("get_me"), [["limits", "routes", "page", "perMinute"], 1]],
    );
    expect(answer).toEqual({ sections: ["overview", "a"], taken: ["/api/me", "check", "/in/pat/a/", "check"] });
  });

  test.each([
    ["404", answering(404), "not_on_page"],
    ["the page for a missing address", answering(302, "people.example/404/"), "not_on_page"],
    ["another address of the site", answering(302, "people.example/feed/"), "page_changed"],
    ["500", answering(500), "time"],
  ])("keeps and stores the pages that it read where one answers with %s", async (_name, seen, reason) => {
    const browser = browserWith((url) => (url.endsWith("/a/") ? seen : pageOf(url)));
    const { answer, again } = await over(
      browser,
      (call) =>
        Effect.gen(function* () {
          const first = yield* call("get_person", { person: "pat", sections: ["overview", "a", "b"] });
          browser.taken();
          yield* call("get_person", { person: "pat", sections: ["overview", "b"] });
          return { answer: first, again: browser.taken() };
        }),
      parts(),
    );
    expect({ sections: readIn(answer), again }).toEqual({ sections: ["overview", "b"], again: [] });
    expect((answer as { readonly notRead: unknown }).notRead).toContainEqual({ section: "a", reason });
  });

  test.each([
    ["the page of the person is missing", "/in/pat/", ["overview", "a"], answering(404), "NotFound"],
    ["every page is missing", "/a/", ["a"], answering(404), "NotFound"],
    ["every page fails", "/a/", ["a"], answering(500), "UpstreamChanged"],
    ["every page leads elsewhere", "/a/", ["a"], answering(302, "people.example/feed/"), "Redirected"],
    ["a page leads to another site", "/a/", ["overview", "a"], answering(302, "other.example/"), "Redirected"],
    ["a page needs a sign-in", "/a/", ["overview", "a"], answering(401), "SignedOut"],
    ["a page asks for a check", "/a/", ["overview", "a"], answering(302, "people.example/checkpoint/"), "AccountCheckpoint"],
    ["a page answers 429", "/a/", ["overview", "a"], answering(429), "Cooldown"],
    ["a page answers 999", "/a/", ["overview", "a"], answering(999), "RequestDenied"],
  ] as const)("ends with the error where %s", async (_name, at, sections, seen, error) => {
    const edits: ReadonlyArray<Edit> = [...parts(), [["auth", "checkpoint"], [{ location: "/checkpoint" }]], [["auth", "errors"], [{ status: 401, error: "SignedOut" }]]];
    expect(await over(browserWith((url) => (url.endsWith(at) ? seen : pageOf(url))), (call) => call("get_person", { person: "pat", sections }), edits)).toEqual({ error });
  });

  test.each([
    ["is lost", "lost", "NetworkUnavailable"],
    ["has no tab", "gone", "SessionUnavailable"],
    ["fails", answering(500), "UpstreamChanged"],
    ["leads elsewhere", answering(302, "people.example/feed/"), "Redirected"],
    ["is missing too", answering(404), "NotFound"],
  ] as const)("ends with the error of the second page where the first is missing and the second %s", async (_name, seen, error) => {
    const browser = browserWith((url) => (url.endsWith("/a/") ? answering(404) : seen));
    expect(await over(browser, (call) => call("get_person", { person: "pat", sections: ["a", "b"] }), parts())).toEqual({ error });
  });

  test("says why each section is left out where the first page is missing and the second never ends", async () => {
    const browser = browserWith((url) => (url.endsWith("/a/") ? answering(404) : "hangs"));
    const answer = await over(
      browser,
      (call) =>
        Effect.gen(function* () {
          const running = yield* Effect.forkChild(call("get_person", { person: "pat", sections: ["a", "b", "c"] }));
          yield* browser.reached(3);
          yield* advance(55_000);
          return yield* Fiber.join(running);
        }),
      parts(),
    );
    expect(answer).toMatchObject({ sections: {}, notRead: expect.arrayContaining(unread(["a", "not_on_page"], ["b", "time"], ["c", "time"])) });
  });

  test.each([
    ["none where it waited for the tab", 0],
    ["one where the first was loading", 1],
    ["two where the second was loading", 2],
  ])("counts %s when it is cancelled", async (_name, given) => {
    const browser = browserWith((url) => (held && url.endsWith(given === 1 ? "/in/pat/" : "/a/") ? "hangs" : pageOf(url)), Effect.void, Effect.suspend(() => (held && given === 0 ? Effect.never : Effect.void)));
    let held = true;
    const left = await over(
      browser,
      (call) =>
        Effect.gen(function* () {
          const running = yield* Effect.forkChild(call("get_person", { person: "pat", sections: ["overview", "a", "b"] }));
          yield* browser.reached(1 + given);
          yield* Fiber.interrupt(running);
          held = false;
          return (yield* Effect.forEach(["ada", "kim", "lee", "sam"], (person) => call("get_person", { person }))).filter((answer) => readIn(answer).length > 0).length;
        }),
      [...parts(), daily(4)],
    );
    expect(left).toBe(4 - given);
  });

  test("counts all its pages when the engine dies", async () => {
    const browser = browserWith((url) => (url.includes("/pat/") ? "hangs" : pageOf(url)));
    const left = await over(
      browser,
      (call, journal) =>
        Effect.gen(function* () {
          yield* Effect.forkChild(call("get_person", { person: "pat", sections: ["overview", "a", "b"] }));
          yield* browser.reached(2);
          yield* journal.recover;
          return (yield* Effect.forEach(["ada", "kim"], (person) => call("get_person", { person }))).filter((answer) => readIn(answer).length > 0).length;
        }),
      [...parts(), daily(4)],
    );
    expect(left).toBe(1);
  });

  const grantOf = (level: "none" | "read", exceptions: ReadonlyArray<string> = []) => ({ ...readable, grant: { ...readable.grant, entries: [{ kind: "account" as const, account: session.account, integration: "fixture", level, exceptions: [...exceptions] }] } });
  test.each([
    ["the account", grantOf("none")],
    ["the action", grantOf("read", ["get_person"])],
  ])("opens no further page once the assistant lost %s, and says so", async (_name, without) => {
    let rights: typeof readable = readable;
    const browser = browserWith((url) => {
      rights = without;
      return pageOf(url);
    });
    const answer = await over(browser, (call) => call("get_person", { person: "pat", sections: ["overview", "a", "b"] }), parts(), Effect.void, () => rights);
    expect({ answer, taken: browser.taken().filter((step) => step !== "check") }).toEqual({ answer: { error: "GrantDenied" }, taken: ["/in/pat/"] });
  });

  test("counts who is signed in once for a call that also loads a page", async () => {
    const answer = await over(browserWith(), (call) => call("get_me", { sections: ["overview"] }), [[["limits", "classes", "reads"], { window: "utcDay", recommended: 1, maximum: 1 }]]);
    expect(readIn(answer)).toEqual(["overview"]);
  });
});
