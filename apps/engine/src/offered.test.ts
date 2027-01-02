import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { layerDispatch, settingsOf } from "@ownmcp.dev/core/dispatcher";
import { ExecutorLease, fixedLease } from "@ownmcp.dev/core/executor";
import { type Authorities, scopeOf } from "@ownmcp.dev/core/grant";
import { compileRecipe } from "@ownmcp.dev/core/recipe";
import { Effect, Exit, Option, Result, Stream } from "effect";
import { enrolled, fixtureLogo, fixtureRecipe, fixtureSite, integration, withJournal } from "../test/platform-engine.ts";
import { described } from "../test/recipe-changes.ts";
import { layerNoRecipes, Recipes } from "./accounts.ts";
import { makeOffered, providerIn, recipeProvider } from "./offered.ts";

const roots: Array<string> = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

test("a recipe answers with one object for as long as it is installed, and the next recipe with another", () => {
  const holding = (recipe: typeof fixtureRecipe) => providerIn({ of: () => Option.some(recipe), logoOf: () => Option.some(fixtureLogo) }, integration);
  const first = Option.getOrThrow(holding(fixtureRecipe));
  expect(Option.getOrThrow(holding(fixtureRecipe))).toBe(first);
  expect(Option.getOrThrow(holding(described("Reads one conversation, repaired.")))).not.toBe(first);
});

test("two integrations with the same recipe each keep their own name for it", () => {
  const recipes = { of: () => Option.some(fixtureRecipe), logoOf: () => Option.some(fixtureLogo) };
  const both = [integration, "another-site", integration].map((id) => Option.getOrThrow(providerIn(recipes, id)));
  expect(both.map(({ id, tools }) => [id, ...new Set(tools.map((tool) => tool.integration))])).toEqual([
    [integration, integration],
    ["another-site", "another-site"],
    [integration, integration],
  ]);
  expect(both[2]).toBe(both[0]);
});

test("a session of recipes answers for a recipe and sends nothing for a provider of another kind", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "ownmcp-offered-"));
  roots.push(root);
  const site = fixtureSite();
  const provider = recipeProvider(integration, fixtureRecipe, fixtureLogo);
  const { limits } = Result.getOrThrow(compileRecipe(fixtureRecipe, { account: "", device: "", generation: 0, subject: undefined }));
  const principal = { _tag: "owner" } as const;
  const held: Authorities = { principal, accounts: [{ kind: "account", account: "a", integration }], tools: provider.tools };
  const seen = await withJournal(root, "fresh", (journal) =>
    Effect.gen(function* () {
      const dispatcherFor = yield* provider.session("device-1", journal, settingsOf(limits), { account: "a", scope: scopeOf(principal), authorities: (work) => work(held, Number.MAX_SAFE_INTEGER) });
      const called = (asked: typeof provider) => Effect.exit(Effect.flatMap(dispatcherFor(asked, enrolled("a")), ({ dispatch }) => dispatch({ tool: "whoami", input: {} })));
      const answered = yield* called(provider);
      const sent = site.requests().length;
      const other = yield* called({ ...provider, id: "other" });
      return { answer: Exit.isSuccess(answered) && answered.value.value, sent, other: Exit.isFailure(other), more: site.requests().length - sent };
    }).pipe(Effect.scoped, Effect.provideService(ExecutorLease, fixedLease(site.executor)), Effect.provide(layerDispatch)),
  );
  expect(seen).toEqual({ answer: { id: "a" }, sent: 1, other: true, more: 0 });
});

test.each([["the private one first", "a-own-site"], ["the public one first", "z-own-site"]])("a name that a private and a public integration share is the public one's from the first look on, with %s", async (_, own) => {
  const held = new Map([[own, { ...fixtureRecipe, isPrivate: true as const }], [integration, fixtureRecipe]]);
  const recipes = { ...Effect.runSync(Effect.provide(Recipes, layerNoRecipes)), of: (id: string) => Option.fromUndefinedOr(held.get(id)), logoOf: () => Option.some(fixtureLogo) };
  const accounts = [own, integration].toSorted().map((id) => ({ ...enrolled(id), integration: id }));
  const offers = await Effect.runPromise(makeOffered({ device: "device-1", known: Effect.succeed([]), current: Effect.succeed(accounts), changes: Stream.empty }, recipes, new Map()).current);
  expect(Object.fromEntries(offers.map(({ provider, tools }) => [provider.id, Result.isSuccess(tools) && tools.success.some(({ name }) => name === "whoami")]))).toEqual({ [own]: false, [integration]: true });
});
