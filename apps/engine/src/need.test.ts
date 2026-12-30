import { expect, test } from "bun:test";
import type { CatalogError } from "@ownmcp.dev/contracts/errors";
import { Effect, Latch, Layer, Option, PubSub, Stream } from "effect";
import { scratch } from "../test/harness.ts";
import { standInRegistry } from "../test/stand-in-registry.ts";
import { freshSelector, layerAccountRegistry } from "./account-registry.ts";
import { AccountRegistry, Installed, layerNoRecipes, Recipes, stateOf } from "./accounts.ts";
import { layerNeeds } from "./need.ts";
import { FenceStore } from "./platform.ts";
import { ShellControl } from "./supervised.ts";

type Row = { readonly site: string; readonly label?: string };

type Step = (at: { readonly registry: AccountRegistry; readonly accounts: ReadonlyArray<string>; readonly names: Map<string, string>; readonly recipeArrives: Effect.Effect<unknown>; readonly storage: { reads: boolean; names: boolean }; readonly opens: Effect.Effect<unknown>; readonly shell: { answers: boolean } }) => Effect.Effect<unknown, unknown>;

const signedOut = (at: number, connection = 1): Step => ({ registry, accounts }) => registry.apply(accounts[at] ?? "", { _tag: "SignedOutSeen", connection });

const checkpoint = (at: number): Step => ({ registry, accounts }) => registry.apply(accounts[at] ?? "", { _tag: "CheckpointSeen", connection: 1 });

const signedIn = (at: number, connection = 1): Step => ({ registry, accounts }) => registry.connect(accounts[at] ?? "", connection, "several");

const disconnected = (at: number): Step => ({ registry, accounts }) => registry.apply(accounts[at] ?? "", { _tag: "Disconnect" });

const needsAfter = (rows: ReadonlyArray<Row>, steps: ReadonlyArray<Step>, before: ReadonlyArray<Step> = []) => {
  const root = scratch("need");
  const accounts = rows.map(freshSelector);
  const names = new Map([["linkedin", "LinkedIn"], ["github", "GitHub"]]);
  const [storage, shell] = [{ reads: true, names: true }, { answers: true }];
  const standIn = standInRegistry(scratch("need-shell"));
  const program = Effect.gen(function* () {
    const registry = yield* AccountRegistry;
    const arrivals = yield* PubSub.unbounded<void>();
    const open = yield* Latch.make(false);
    const at = { registry, accounts, names, recipeArrives: PubSub.publish(arrivals, undefined), storage, opens: open.open, shell };
    yield* Effect.forEach(rows, ({ site }, index) => registry.enrol(accounts[index] ?? "", site, "several"));
    yield* Effect.forEach(before, (step) => step(at));
    const known = Effect.suspend(() =>
      storage.reads
        ? Effect.map(registry.known, (held) =>
            held.flatMap(({ held: account, ...row }) => {
              const state = stateOf(account);
              const label = storage.names ? rows[accounts.indexOf(row.account)]?.label : undefined;
              return state === "erased" ? [] : [{ ...row, state, ...(label === undefined ? {} : { label }) }];
            }),
          )
        : Effect.fail<CatalogError>({ _tag: "StoreRefused" }),
    );
    const services = Layer.mergeAll(
      Layer.succeed(AccountRegistry)(registry),
      Layer.effect(Recipes)(Effect.map(Recipes, (recipes) => ({ ...recipes, changes: Stream.fromPubSub(arrivals) }))).pipe(Layer.provide(layerNoRecipes)),
      Layer.succeed(Installed)({ known, ever: Effect.succeed([]), integrationOf: () => Option.none(), formerly: (site) => Option.map(Option.fromUndefinedOr(names.get(site)), (name) => ({ name, tools: [] })), usable: () => [], withoutAccounts: () => [] }),
      Layer.succeed(FenceStore)({ open: Effect.succeed(true), opened: open.await, use: () => Effect.fail<CatalogError>({ _tag: "StoreRefused" }) }),
      Layer.succeed(ShellControl)({ ...standIn.shell, need: (needs) => Effect.andThen(standIn.shell.need(needs), shell.answers ? Effect.void : Effect.fail({ _tag: "OutcomeUnknown" } as const)) }),
    );
    yield* Layer.build(Layer.provide(layerNeeds, services));
    yield* Effect.sleep("100 millis");
    yield* Effect.forEach(steps, (step) => Effect.andThen(step(at), Effect.sleep("100 millis")));
  });
  return Effect.runPromise(Effect.scoped(Effect.provide(program, layerAccountRegistry(root)))).then(() => standIn.needs.map(({ connected, ...needs }) => ({ connected, list: needs.accounts.map(({ account, link, name, title, text }) => [accounts.indexOf(account), link === `ownmcp://accounts/${account}`, name, title, text]) })));
};

const listsAfter = (...given: Parameters<typeof needsAfter>) => needsAfter(...given).then((needs) => needs.map(({ list }) => list));

const out = (at: number, site: string, name = `${site} 1`) => [at, true, name, `You are signed out of ${site}`, `${name}: Sign in again so that assistants and apps can reach ${site}.`];

test("the desktop app gets the list once after the start of the engine, also an empty one, and once per change", async () => {
  expect(await listsAfter([{ site: "linkedin" }], [signedOut(0), signedOut(0), checkpoint(0), signedIn(0), signedIn(0)])).toEqual([[], [out(0, "LinkedIn")], [[0, true, "LinkedIn 1", "LinkedIn wants to confirm that it is you", "LinkedIn 1: Confirm it in OwnMCP so that assistants and apps can reach LinkedIn."]], []]);
});

test("an account that needs a person before the start is on the first list", async () => {
  expect(await listsAfter([{ site: "linkedin" }], [], [signedOut(0)])).toEqual([[out(0, "LinkedIn")]]);
});

test("the text starts with the name of the account on one line, the titles of one site are equal, and a disconnected account is on no list", async () => {
  const rows = [{ site: "linkedin", label: " \"R&D\"\n <b>new</b>" }, { site: "github", label: "Code" }, { site: "linkedin" }];
  expect(await listsAfter(rows, [signedOut(1), signedOut(2), signedOut(0), disconnected(0)])).toEqual([
    [],
    [out(1, "GitHub", "Code")],
    [out(1, "GitHub", "Code"), out(2, "LinkedIn", "LinkedIn 2")],
    [out(1, "GitHub", "Code"), out(0, "LinkedIn", '"R&D" <b>new</b>'), out(2, "LinkedIn", "LinkedIn 2")],
    [out(1, "GitHub", "Code"), out(2, "LinkedIn", "LinkedIn 2")],
  ]);
});

test("a failed read of the accounts empties no list", async () => {
  const reads = (value: boolean): Step => ({ storage, recipeArrives }) => Effect.andThen(Effect.sync(() => void (storage.reads = value)), recipeArrives);
  expect(await listsAfter([{ site: "linkedin" }], [signedOut(0), reads(false), reads(true), signedIn(0)])).toEqual([[], [out(0, "LinkedIn")], []]);
});

test("a list that the desktop app did not take goes out again with the next change", async () => {
  const answers = (value: boolean): Step => ({ shell }) => Effect.sync(() => void (shell.answers = value));
  const again: Step = ({ recipeArrives }) => recipeArrives;
  expect(await listsAfter([{ site: "linkedin" }], [answers(false), signedOut(0), answers(true), again, again])).toEqual([[], [out(0, "LinkedIn")], [out(0, "LinkedIn")]]);
});

test("a recipe with another name for the site changes the words on the list", async () => {
  const renamed: Step = ({ names, recipeArrives }) => Effect.andThen(Effect.sync(() => void names.set("linkedin", "LinkedIn Jobs")), recipeArrives);
  expect(await listsAfter([{ site: "linkedin" }], [signedOut(0), renamed])).toEqual([[], [out(0, "LinkedIn")], [out(0, "LinkedIn Jobs")]]);
});

test("a text gets the label of its account once the keyring opens", async () => {
  const keyring = (isOpen: boolean): Step => ({ storage, opens }) => Effect.andThen(Effect.sync(() => void (storage.names = isOpen)), isOpen ? opens : Effect.void);
  const rows = [{ site: "linkedin", label: "Work" }, { site: "linkedin", label: "Home" }];
  expect(await listsAfter(rows, [keyring(true)], [signedOut(1), keyring(false)])).toEqual([[out(1, "LinkedIn", "LinkedIn 2")], [out(1, "LinkedIn", "Home")]]);
});

test("the desktop app learns when the first account is connected and when the last one is gone", async () => {
  expect(await needsAfter([{ site: "linkedin" }, { site: "github" }], [signedIn(0, 2), signedIn(1, 2), signedOut(0, 3), disconnected(1), disconnected(0)], [disconnected(0), disconnected(1)])).toEqual([
    { connected: false, list: [] },
    { connected: true, list: [] },
    { connected: true, list: [out(0, "LinkedIn")] },
    { connected: false, list: [] },
  ]);
});
