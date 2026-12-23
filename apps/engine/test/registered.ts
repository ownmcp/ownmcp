import { Effect, Layer, Option, Stream } from "effect";
import { freshSelector, layerAccountRegistry, layerRegistered } from "../src/account-registry.ts";
import { AccountRegistry, AccountSource, type Enrolled, Recipes } from "../src/accounts.ts";
import { AccountLease } from "../src/dispatch.ts";
import type { Enrolment } from "../src/engine.ts";
import { enrolled, fixtureLogo, fixtureRecipes, integration, seedAccounts } from "./platform-engine.ts";

export const inRegistry = <A, E>(root: string, use: (registry: AccountRegistry) => Effect.Effect<A, E>) => Effect.runPromise(Effect.scoped(Effect.provide(Effect.flatMap(AccountRegistry, use), layerAccountRegistry(root))));

const bound = (rows: ReadonlyArray<Enrolled>) => rows.map(({ account, paused }) => enrolled(account, paused));

const signedIn = Layer.effect(AccountSource)(
  Effect.map(AccountSource, (source) => AccountSource.of({ ...source, device: "device-1", current: Effect.map(source.current, bound), changes: Stream.map(source.changes, bound) })),
).pipe(Layer.provide(layerRegistered));

const recipes = Layer.succeed(Recipes)({ of: (named) => Option.fromUndefinedOr(fixtureRecipes.get(named)), logoOf: () => Option.some(fixtureLogo) });

export const enrolmentIn = (root: string, lease: AccountLease["Service"]): Enrolment => Layer.mergeAll(signedIn, recipes, Layer.succeed(AccountLease)(lease)).pipe(Layer.provideMerge(layerAccountRegistry(root)));

export const joinedIn = async (root: string, count: number) => {
  const accounts = Array.from({ length: count }, freshSelector);
  await inRegistry(root, (registry) => Effect.forEach(accounts, (account) => registry.enrol(account, integration, "several")));
  await seedAccounts(root, accounts);
  return accounts;
};
