import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { errorMeta, toToolResult } from "@ownmcp.dev/contracts/errors";
import type { ReplayCase } from "@ownmcp.dev/format/cases";
import { runCase } from "@ownmcp.dev/format/replay";
import { Effect, Layer, Result, type Schema } from "effect";
import { Digest } from "effect/crypto";
import { caseOf, people, written } from "../format/test/people.ts";
import { makeDispatcher, settingsOf } from "./dispatcher.ts";
import { type Executor, ExecutorLease, fixedLease, type PageVisited, type SessionReply } from "./executor.ts";
import { compileRecipe, type RecipeContext } from "./recipe.ts";
import { layerZones } from "./schedule.ts";
import { always, fencedBy, grantedFor, session } from "./test/dispatch.ts";
import { runAt, start, withJournal } from "./test/journal-store.ts";
import { recorded } from "./test/recorded.ts";

type Json = Schema.Json;

const { operations, tools, limits } = written();
const picked = (from: object, ...names: ReadonlyArray<string>) => Object.fromEntries(Object.entries(from).filter(([name]) => names.includes(name)));
const { changes: _, weekly: _weekly, ...classes } = limits.classes;
const recipe = people(
  [["operations"], picked(operations, "me", "member")],
  [["tools"], picked(tools, "search_people", "list_tracked")],
  [["presses"], undefined],
  [["limits", "classes"], classes],
  [["auth", "signedOut"], [{ location: "/login" }]],
  [["auth", "checkpoint"], [{ location: "/checkpoint" }]],
);
const context: RecipeContext = { account: "a", device: "d", generation: 1, subject: "m-0" };
const compiled = Result.getOrThrow(compileRecipe(recipe, context));

const site = "https://people.example";
const shown = (text: string) => ({ text, links: [], ageSeconds: 0 });
const readAs = (landing: string, entries = 3, kept: ReadonlyArray<string> = []) => ({ landing, fields: {}, entries, kept, regions: { main: { text: "Found", links: [] } } });
const found = (query: string, entries?: number, kept?: ReadonlyArray<string>) => ({ page: { url: `${site}/search/people/?${query}` }, read: readAs("/search/people/", entries, kept) });
const tracked = (entries: number, further: boolean, number?: number) => ({ page: { url: `${site}/tracker/`, ...(number === undefined ? {} : { number }) }, read: { ...readAs("/tracker/", entries), ...(further ? { further } : {}) } });
const member = (urn: string) => ({ request: { method: "GET" as const, url: `${site}/api/people/pat` }, reply: { status: 200, json: { urn } } });

const classOf = (result: Result.Result<Json, Parameters<typeof toToolResult>[0]>) => (Result.isSuccess(result) ? { result: result.success } : { error: toToolResult(result.failure)._meta[errorMeta].class });

const readable = grantedFor({ search_people: "read", list_tracked: "read" });

const calledOn = async (executor: Executor, calls: ReadonlyArray<{ readonly tool: string; readonly input: Json } | ((before: Json) => { readonly tool: string; readonly input: Json })>, rights = () => readable) => {
  const directory = await mkdtemp(path.join(tmpdir(), "ownmcp-page-task-"));
  try {
    return await runAt(
      withJournal(
        path.join(directory, "dispatch.sqlite"),
        (journal) =>
          Effect.gen(function* () {
            const authorities = fencedBy(Effect.sync(rights));
            const dispatcher = yield* makeDispatcher<never>(journal, settingsOf(compiled.limits, always), compiled.bindings, { ...session, authorities });
            const outcomes: Array<ReturnType<typeof classOf>> = [];
            let before: Json = null;
            for (const call of calls) {
              const outcome = classOf(yield* Effect.result(Effect.map(dispatcher.dispatch(typeof call === "function" ? call(before) : call), ({ value }) => value)));
              outcomes.push(outcome);
              before = "result" in outcome ? outcome.result : null;
            }
            return { outcomes, cooled: yield* Effect.exit(journal.cooled(session.account, site)) };
          }).pipe(Effect.provideService(ExecutorLease, fixedLease(executor)), Effect.provide(Layer.mergeAll(Digest.layerWebCrypto, layerZones)), Effect.scoped),
        { generation: "fresh" },
      ),
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
};

const through = async (replayCase: ReplayCase) => {
  const origin = recorded(replayCase);
  const { outcomes } = await calledOn(origin.executor, [{ tool: replayCase.tool, input: replayCase.input ?? {} }]);
  return { outcome: outcomes[0], strays: origin.strays(), limits: origin.visits().map(({ limit }) => limit) };
};

const answering = (seen: PageVisited): Executor => ({ prepare: () => Effect.void, read: () => Effect.die("no request belongs to this call"), write: () => Effect.die("no write belongs to this call"), visits: (_call, walk) => walk(() => Effect.succeed(seen)) });

const replying = (reply: Partial<SessionReply>) => answering({ kind: "reply", reply: { status: 200, headers: {}, body: "", ...reply } });

describe("a tool that reads a page", () => {
  const cases: ReadonlyArray<readonly [string, ReplayCase, ReadonlyArray<number>]> = [
    ["reads the page of its input", caseOf("search_people", { words: "ai", limit: 25 }, { result: shown("Found") }, [found("keywords=ai&start=0")]), [0]],
    ["asks for the value of a filter first", caseOf("search_people", { words: "ai", knows: "pat" }, { result: { ...shown("Found"), ignoredFilters: ["knows"] } }, [member("urn:person:p-7"), found("keywords=ai&knows=%5B%22p-7%22%5D&start=0")]), [0]],
    ["opens no page after a lookup of another kind", caseOf("search_people", { words: "ai", knows: "pat" }, { error: "UpstreamChanged" }, [member("urn:company:7")]), []],
    ["answers an empty page as an empty text", caseOf("search_people", { words: "ai" }, { result: shown("") }, [{ page: { url: `${site}/search/people/?keywords=ai&start=0` }, absent: true }]), [0]],
    ["names a page that changed", caseOf("search_people", { words: "ai" }, { error: "UpstreamChanged" }, [{ page: { url: `${site}/search/people/?keywords=ai&start=0` }, failed: "UpstreamChanged" }]), [0]],
    ["refuses a continuation that it never gave", caseOf("search_people", { words: "ai", continuation: "search:3" }, { error: "InputInvalid" }, []), []],
  ];

  test.each(cases)("%s", async (_name, replayCase, wanted) => {
    expect(await through(replayCase)).toEqual({ outcome: replayCase.expect as never, strays: [], limits: [...wanted] });
    if (!("continuation" in (replayCase.input as object))) expect((await Effect.runPromise(runCase(recipe, replayCase))).failures).toEqual([]);
  });

  test.each([
    ["by address", "search_people", { words: "ai" }, [found("keywords=ai&start=0", 10), found("keywords=ai&start=25", 4)]],
    ["by the numbers below the list", "list_tracked", {}, [tracked(9, true), tracked(10, false, 2)]],
  ] as const)("goes on to the next page %s, and ends after the last one", async (_name, tool, input, exchanges) => {
    const origin = recorded(caseOf(tool, input, { result: null }, exchanges));
    const { outcomes } = await calledOn(origin.executor, [{ tool, input }, (before) => ({ tool, input: { ...input, continuation: (before as { readonly continuation: string }).continuation } })]);
    expect({ outcomes, strays: origin.strays() }).toEqual({ outcomes: [{ result: { ...shown("Found"), continuation: expect.any(String) } }, { result: shown("Found") }], strays: [] });
  });

  test.each([
    ["the sign-in page", { status: 302, redirect: `${site}/login?next=1` }, "SignedOut"],
    ["a security check", { status: 302, redirect: `${site}/checkpoint/challenge` }, "AccountCheckpoint"],
    ["the page for a missing address", { status: 302, redirect: `${site}/404/` }, "NotFound"],
    ["another page", { status: 302, redirect: `${site}/feed/` }, "Redirected"],
    ["404", { status: 404 }, "NotFound"],
    ["500", { status: 500 }, "UpstreamChanged"],
    ["429", { status: 429 }, "Cooldown"],
    ["999", { status: 999 }, "RequestDenied"],
  ] as const)("gives %s its own error", async (_name, reply, error) => {
    expect((await calledOn(replying(reply), [{ tool: "search_people", input: { words: "ai" } }])).outcomes).toEqual([{ error }]);
  });

  test.each([
    [{ status: 429 }, 60_000],
    [{ status: 429, headers: { "retry-after": "300" } }, 300_000],
    [{ status: 999 }, 3_600_000],
  ])("rests the account after %j", async (reply, wait) => {
    const { cooled } = await calledOn(replying(reply), [{ tool: "search_people", input: { words: "ai" } }]);
    expect(JSON.stringify(cooled)).toContain(String(start + wait));
  });

  test("is SessionUnavailable where the browser opens no page", async () => {
    const { visits: _visits, ...without } = replying({});
    expect((await calledOn(without, [{ tool: "search_people", input: { words: "ai" } }])).outcomes).toEqual([{ error: "SessionUnavailable" }]);
  });

  test("opens no page for an assistant that lost its right while the page waited for the tab", async () => {
    let rights: typeof readable = readable;
    let opened = 0;
    const waiting: Executor = {
      ...replying({}),
      visits: (_call, walk) =>
        Effect.suspend(() => {
          rights = { ...readable, tools: [] };
          return walk(() => Effect.sync(() => ({ kind: "absent", opened: (opened += 1) })));
        }),
    };
    const { outcomes } = await calledOn(waiting, [{ tool: "search_people", input: { words: "ai" } }], () => rights);
    expect({ outcomes, opened }).toEqual({ outcomes: [{ error: "GrantDenied" }], opened: 0 });
  });
});
