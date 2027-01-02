import fs from "node:fs";
import path from "node:path";
import { BunServices } from "@effect/platform-bun";
import { ListedAttempt } from "@ownmcp.dev/contracts/device-activity";
import { AccountList, type Grant, type Level } from "@ownmcp.dev/contracts/grant";
import { Effect, Layer, Result, Schema, Stream } from "effect";
import { freshSelector, layerAccountRegistry, layerRegistered, registryFile } from "../src/account-registry.ts";
import { AccountRegistry, AccountSource, type Enrolled } from "../src/accounts.ts";
import { AccountLease } from "../src/dispatch.ts";
import type { Enrolment } from "../src/engine.ts";
import { type Instrument, layerChromeLease, type SignIn } from "../src/lease.ts";
import type { RecipeFollower } from "../src/recipe-changes.ts";
import { scratch } from "./harness.ts";
import { type actionOver, callAction, enrolled, errorClassOf, fixtureRecipes, integration, mcpAt, platformAt, recipesFrom, runDaemon, scriptedLease, seedAccounts, testEndpoint } from "./platform-engine.ts";

const decodeList = Schema.decodeUnknownSync(AccountList);

export const decodeAttempts = Schema.decodeUnknownSync(Schema.toType(Schema.Struct({ attempts: Schema.Array(ListedAttempt) })));

export const lostIntegration = "lost-site";

const closers: Array<() => Promise<unknown>> = [];

export const closeAll = async () => {
  for (const close of closers.splice(0).reverse()) await close();
};

export const inRegistry = <A, E>(root: string, use: (registry: AccountRegistry) => Effect.Effect<A, E>) => Effect.runPromise(Effect.scoped(Effect.provide(Effect.flatMap(AccountRegistry, use), layerAccountRegistry(root))));

const signedInAs = (personOf: (account: string) => string) => {
  const bound = (rows: ReadonlyArray<Enrolled>) => rows.map(({ account, integration, paused, connection }) => ({ ...enrolled(account, paused), integration, bindings: enrolled(personOf(account)).bindings, connection }));
  return Layer.effect(AccountSource)(
    Effect.map(AccountSource, (source) => AccountSource.of({ ...source, device: "device-1", current: Effect.map(source.current, bound), changes: Stream.map(source.changes, bound) })),
  ).pipe(Layer.provide(layerRegistered));
};

export const enrolmentWith = (lease: AccountLease["Service"], installed = fixtureRecipes): Enrolment => Layer.mergeAll(
  signedInAs((account) => account),
  recipesFrom(installed),
  Layer.succeed(AccountLease)(lease),
);

export const chromeAs = (root: string, person: string, signIn: SignIn, instrument: Instrument): Enrolment =>
  layerChromeLease(root, signIn, undefined, instrument).pipe(
    Layer.provideMerge(
      Layer.merge(
        signedInAs(() => person),
        recipesFrom(fixtureRecipes),
      ),
    ),
    Layer.provide(BunServices.layer),
  );

export const joinedIn = async (root: string, count: number) => {
  const accounts = Array.from({ length: count }, freshSelector);
  await inRegistry(root, (registry) => Effect.forEach(accounts, (account) => registry.enrol(account, integration, "several")));
  await seedAccounts(root, accounts);
  return accounts;
};

export const withLostIn = async (root: string) => {
  const [kept, lost] = [freshSelector(), freshSelector()];
  await inRegistry(root, (registry) => Effect.andThen(registry.enrol(kept, integration, "several"), registry.enrol(lost, lostIntegration, "several")));
  await seedAccounts(root, [kept, lost]);
  return { kept, lost };
};

export const startedOn = async (root: string, enrolment: Enrolment, follow?: RecipeFollower, shell?: Parameters<typeof runDaemon>[6]) => {
  const target = testEndpoint(scratch("account-endpoint"));
  const engine = runDaemon(platformAt(root).place, target, undefined, enrolment, undefined, follow, shell);
  await engine.announced;
  let stopping: Promise<unknown> | undefined;
  const stop = () => (stopping ??= engine.stop());
  closers.push(stop);
  const stateOf = async (account: string) => decodeList(await callAction(target, "account list", {})).accounts.find(({ selector }) => selector === account)?.state;
  return { target, stop, stateOf, logs: engine.logs };
};

export const startedAt = (root: string, acquire: Parameters<typeof scriptedLease>[0], retire: AccountLease["Service"]["retire"] = () => Effect.void, missing?: string) =>
  startedOn(root, enrolmentWith({ ...scriptedLease(acquire).lease, retire }, new Map([...fixtureRecipes].filter(([named]) => named !== missing))));

export const grantedIn = (root: string, levels: { readonly [account: string]: Level }, exceptions: ReadonlyArray<string> = [], profiles: ReadonlyArray<string> = ["default"]) => {
  const grants = profiles.map((profile): Grant => ({
    principal: { entry: "stdio", profile },
    selection: { kind: "namedAccounts" },
    newTools: "level",
    known: [],
    entries: Object.entries(levels).map(([account, level]) => ({ kind: "account", account, integration, level, exceptions })),
  }));
  fs.writeFileSync(path.join(root, "profiles.json"), JSON.stringify({ profiles: profiles.map((id) => ({ id, desktopControl: true })), grants }));
};

export const assistantAt = async (target: Parameters<typeof mcpAt>[0], profile = "default") => {
  const client = await mcpAt(target, profile);
  closers.push(async () => client.close());
  const outcome = async (name: string, input: Parameters<typeof client.called>[1]) => {
    const reply = await client.called(name, input);
    return reply.error?.code ?? errorClassOf(reply) ?? reply.result?.["structuredContent"];
  };
  return { ...client, outcome };
};

export const answerOf = async (reply: ReturnType<typeof actionOver>): Promise<unknown> => {
  const result = await reply;
  if (Result.isSuccess(result)) return result.success;
  return "paths" in result.failure ? [result.failure._tag, result.failure.paths] : result.failure._tag;
};

export const until = async (holds: () => Promise<boolean>) => {
  for (const deadline = Date.now() + 10_000; Date.now() < deadline; await Bun.sleep(20)) if (await holds()) return true;
  return false;
};

export const gate = () => {
  const reached = Promise.withResolvers<void>();
  const opened = Promise.withResolvers<void>();
  return { reached: reached.promise, open: opened.resolve, wait: Effect.promise(() => (reached.resolve(), opened.promise)) };
};

const holder = `
import { Database } from "bun:sqlite";
const db = new Database(process.env.REGISTRY);
if (process.env.ALONE === "yes") db.exec("PRAGMA locking_mode = EXCLUSIVE");
db.exec("BEGIN IMMEDIATE");
console.log("held");
await Bun.stdin.text();
db.exec("ROLLBACK");
db.close();
`.replaceAll("\n", " ");

export const holding = async (root: string, alone = false) => {
  const other = Bun.spawn([process.execPath, "-e", holder], { env: { ...process.env, REGISTRY: registryFile(root), ALONE: alone ? "yes" : "no" }, stdin: "pipe", stdout: "pipe", stderr: "inherit" });
  await other.stdout.getReader().read();
  return async () => {
    void other.stdin.end();
    await other.exited;
  };
};

export const whileHeld = async <A>(root: string, use: () => Promise<A>, alone = false) => {
  const release = await holding(root, alone);
  try {
    return await use();
  } finally {
    await release();
  }
};
