import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import { type Dispatcher, makeDispatcher, settingsOf } from "@ownmcp.dev/core/dispatcher";
import { ExecutorLease, fixedLease, type HostedExecutor } from "@ownmcp.dev/core/executor";
import { answerOf, type Held, MirrorAnswers } from "@ownmcp.dev/core/mirror-answers";
import { compileRecipe } from "@ownmcp.dev/core/recipe";
import { validateRecipe } from "@ownmcp.dev/format/document";
import { visitPages } from "@ownmcp.dev/format/visits";
import { Clock, Deferred, Effect, Fiber, Layer, Option, Result, Schema } from "effect";
import { Digest } from "effect/crypto";
import { layerZones } from "../../core/schedule.ts";
import { always, fencedBy, grantedFor, session } from "../../core/test/dispatch.ts";
import { withJournal } from "../../core/test/journal-store.ts";
import { account, bound, data, opened, printSamplesAtTheEnd, probeAt, run, signIn, started } from "./chrome.ts";
import { readerAt, whole } from "./page-support.ts";
import { FixtureSite } from "@ownmcp.dev/fixture-site";

printSamplesAtTheEnd();

const source = readFileSync(new URL("../../../fixtures/site/recipe/recipe.json", import.meta.url), "utf8");

type Parts = { readonly [section: string]: { readonly end: string; readonly query?: ReadonlyArray<{ readonly name: string; readonly value: string }>; readonly withinMs?: number } };

const profile: Parts = { overview: { end: "overview" }, experience: { end: "experience" }, skills: { end: "skills" } };

const compiledAt = (origin: string, transport: string, parts = profile) => {
  const document = JSON.parse(source.replaceAll("http://127.0.0.1:8787", origin).replaceAll("http://127.0.0.1:8788", transport));
  const person = { type: "object", properties: { person: { type: "string", minLength: 1 } }, required: ["person"] };
  const mapped = <A>(make: (part: Parts[string], name: string) => A) => Object.fromEntries(Object.entries(parts).map(([name, part]) => [name, make(part, name)]));
  document.notFound = [{ location: "/404" }];
  document.entities = { ...document.entities, person: { schema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] }, key: "id", class: "cache", maxAge: 0 } };
  document.pages = mapped(({ end, query = [], withinMs = 8_000 }) => ({
    origin,
    path: `/reading/people/{person}/${end}/`,
    input: person,
    request: { query, slots: { person: { from: "input", field: "person" } } },
    class: "read",
    weight: 1,
    route: "api",
    cache: { maxAge: 3600, entity: "person", key: "person" },
    page: { regions: { main: { select: "main", characters: 10_000 } }, fields: { name: "main h1" }, quiet: { forMs: 400, withinMs } },
  }));
  document.tools = { get_person: { description: "Reads a person.", task: { kind: "sections", head: { as: "person", input: "person", name: "name" }, sections: mapped((_part, name) => ({ description: `The part ${name}.`, page: name })), default: Object.keys(parts).slice(0, 1) } } };
  return Result.getOrThrow(compileRecipe(Result.getOrThrow(validateRecipe(new TextEncoder().encode(JSON.stringify(document)))), { account, device: "d", generation: 1, subject: "a" }));
};

const memory = () => {
  const held = new Map<string, Held>();
  return MirrorAnswers.of({
    get: (_account, entity, key) => Effect.sync(() => Option.flatMap(Option.fromUndefinedOr(held.get(`${entity}/${key}`)), answerOf)),
    update: (_account, entity, key, next) => Effect.sync(() => void held.set(`${entity}/${key}`, next(Option.fromUndefinedOr(held.get(`${entity}/${key}`))))),
  });
};

const dispatching = <A, E>({ limits, bindings }: ReturnType<typeof compiledAt>, executor: HostedExecutor, use: (dispatch: Dispatcher["dispatch"]) => Effect.Effect<A, E>) =>
  Effect.flatMap(data, (root) =>
    withJournal(
      path.join(root, "sections.sqlite"),
      (journal) => Effect.flatMap(makeDispatcher<never>(journal, settingsOf(limits, always), bindings, { ...session, authorities: fencedBy(Effect.succeed(grantedFor({ get_person: "read" }))) }), ({ dispatch }) => use(dispatch)),
      { generation: "fresh" },
    ).pipe(Effect.provideService(ExecutorLease, fixedLease(executor)), Effect.provideService(MirrorAnswers, memory()), Effect.provide(Layer.mergeAll(Digest.layerWebCrypto, layerZones))),
  );

const Answer = Schema.Struct({ person: Schema.Unknown, sections: Schema.Record(Schema.String, Schema.Struct({ text: Schema.String })), notRead: Schema.Array(Schema.Unknown) });

describe("a tool that reads sections in Chrome", () => {
  test("waits for the call before it no longer than it can still start a page, and the next call reads", async () => {
    const seen = await run(
      Effect.gen(function* () {
        const site = yield* FixtureSite;
        const browser = yield* started(yield* data);
        const page = yield* opened(browser, site.origin);
        yield* signIn(page, "a");
        const executor = yield* bound(browser, page.targetId, site.origin, undefined, { reader: readerAt(browser, site.origin) });
        const begun = yield* Clock.currentTimeMillis;
        const call = (within: number, walk: Effect.Effect<string>) => Effect.match(executor.visits({ account, operation: "overview", startBy: begun + within }, () => walk), { onFailure: ({ _tag }) => _tag, onSuccess: (read) => read });
        const reading = yield* Deferred.make<void>();
        const over = yield* Deferred.make<void>();
        const first = yield* Effect.forkChild(call(40_000, Effect.as(Effect.andThen(Deferred.succeed(reading, undefined), Deferred.await(over)), "first")));
        yield* Deferred.await(reading);
        const late = yield* call((yield* Clock.currentTimeMillis) - begun + 1_500, Effect.succeed("late"));
        const next = yield* Effect.forkChild(call(40_000, Effect.succeed("next")));
        yield* Deferred.succeed(over, undefined);
        return [yield* Fiber.join(first), late, yield* Fiber.join(next)];
      }),
    );
    expect(seen).toEqual(["first", "ReplyLost", "next"]);
  }, 60_000);

  test("reads them with one check of the account before the first page and one after the last, and keeps none of a person who is signed out at the end", async () => {
    const seen = await run(
      Effect.gen(function* () {
        const site = yield* FixtureSite;
        const browser = yield* started(yield* data);
        const page = yield* opened(browser, site.origin);
        yield* signIn(page, "a");
        let checks = 0;
        let isOver = false;
        const executor = yield* bound(browser, page.targetId, site.origin, undefined, {
          reader: readerAt(browser, site.origin),
          proof: (origin, origins) => {
            const probe = probeAt(origin, undefined, origins);
            return { ...probe, decode: (reply, input) => Effect.suspend(() => ((checks += 1), isOver && checks % 2 === 0 ? probe.decode({ ...reply, status: 401 }, input) : probe.decode(reply, input))) };
          },
        });
        return yield* dispatching(compiledAt(site.origin, site.transportOrigin), executor, (dispatch) =>
          Effect.gen(function* () {
            const call = (person: string, sections: ReadonlyArray<string>) =>
              Effect.gen(function* () {
                checks = 0;
                const before = (yield* site.arrivals).length;
                const answer = yield* Effect.result(dispatch({ tool: "get_person", input: { person, sections } }));
                const loaded = (yield* site.arrivals).slice(before).flatMap(({ path: at, destination }) => (destination === "document" ? [at.replace("/reading/people/", "")] : []));
                const told = Result.isFailure(answer) ? answer.failure._tag : yield* Schema.decodeUnknownEffect(Answer)(answer.success.value);
                return { told, loaded, checks };
              });
            const every = ["overview", "experience", "skills"];
            const first = yield* call("tamsin-vale", ["overview", "experience"]);
            const more = yield* call("tamsin-vale", every);
            const stored = yield* call("tamsin-vale", every);
            isOver = true;
            const left = yield* call("bram-tollund", ["overview"]);
            isOver = false;
            return { first, more, stored, left, again: yield* call("bram-tollund", ["overview"]) };
          }),
        );
      }),
    );
    const text = (part: string) => ({ text: expect.stringContaining(part) });
    expect(seen).toMatchObject({
      first: { told: { person: { id: "tamsin-vale", name: "Tamsin Vale-Okeke" }, sections: { overview: text("sheep"), experience: text("Leads six planners") }, notRead: [{ section: "skills", reason: "not_asked" }] }, loaded: ["tamsin-vale/overview/", "tamsin-vale/experience/"], checks: 2 },
      more: { told: { sections: { overview: text("sheep"), experience: text("Leads six planners"), skills: text("Queueing theory") }, notRead: [] }, loaded: ["tamsin-vale/skills/"], checks: 2 },
      stored: { told: { sections: { skills: text("Queueing theory") } }, loaded: [], checks: 0 },
      left: { told: "SignedOut", loaded: ["bram-tollund/overview/"], checks: 2 },
      again: { loaded: ["bram-tollund/overview/"], checks: 2 },
    });
  }, 60_000);

  test("ends within 60 s with the pages that it has and says time for the rest when six pages are slow", async () => {
    const names = ["a", "b", "c", "d", "e", "f"];
    const slow: Parts = Object.fromEntries(names.map((name) => [name, { end: "experience", query: [{ name: "delay", value: "15000" }, { name: "part", value: name }], withinMs: 20_000 }]));
    const seen = await run(
      Effect.gen(function* () {
        const site = yield* FixtureSite;
        const browser = yield* started(yield* data);
        const page = yield* opened(browser, site.origin);
        yield* signIn(page, "a");
        const executor = yield* bound(browser, page.targetId, site.origin, undefined, { reader: readerAt(browser, site.origin) });
        const begun = yield* Clock.currentTimeMillis;
        const { value } = yield* dispatching(compiledAt(site.origin, site.transportOrigin, slow), executor, (dispatch) => dispatch({ tool: "get_person", input: { person: "tamsin-vale", sections: names } }));
        const { sections, notRead } = yield* Schema.decodeUnknownEffect(Answer)(value);
        return { isInTime: (yield* Clock.currentTimeMillis) - begun <= 60_000, read: Object.keys(sections), full: Object.values(sections).every(({ text }) => text.includes("Leads six planners")), notRead };
      }),
    );
    expect(seen.read.length).toBeGreaterThanOrEqual(2);
    expect(seen).toEqual({ isInTime: true, read: names.slice(0, seen.read.length), full: true, notRead: names.slice(seen.read.length).map((section) => ({ section, reason: "time" })) });
    expect(seen.notRead.length).toBeGreaterThanOrEqual(2);
  }, 120_000);

  test("gives the text of a page that starts late and never comes to rest", async () => {
    const seen = await run(
      Effect.gen(function* () {
        const site = yield* FixtureSite;
        const browser = yield* started(yield* data);
        const page = yield* opened(browser, site.origin);
        yield* signIn(page, "a");
        const executor = yield* bound(browser, page.targetId, site.origin, undefined, { reader: readerAt(browser, site.origin) });
        const now = yield* Clock.currentTimeMillis;
        const url = `${site.origin}/reading/people/tamsin-vale/experience?streams=text`;
        return yield* executor.visits({ account, operation: "late", startBy: now + 10_000 }, (open) =>
          visitPages(["late"], now - 44_000, () => undefined, (_page, notAfter) =>
            Effect.map(open({ account, operation: "late", url, page: whole, notAfter }), (found) => (found.kind === "read" ? { read: found.page } : { notRead: "page_changed" as const })),
          ),
        );
      }),
    );
    const read = seen.loaded.get("late")?.read;
    expect([[...seen.notRead], read?.regions["main"]?.text.includes("Leads six planners"), read?.unsettled]).toEqual([[], true, true]);
  }, 60_000);
});
