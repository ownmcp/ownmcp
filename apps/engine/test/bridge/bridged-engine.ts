import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { RegistryShown } from "@ownmcp.dev/contracts/grant";
import { SessionUnavailable } from "@ownmcp.dev/core/executor";
import { Duration, Effect, Layer, Option, Schema } from "effect";
import { chatBridge } from "../../../../fixtures/chat/bridge.ts";
import capabilities from "../../../../fixtures/chat/capabilities.json";
import { HeldRetry } from "../../src/account-data.ts";
import { freshSelector } from "../../src/account-registry.ts";
import { BridgeConnections } from "../../src/bridge/host.ts";
import { type Declared, Development, OwnBridges } from "../../src/bridge/own-bridges.ts";
import { Candidates } from "../../src/candidates.ts";
import { Connects, PersonSteps } from "../../src/connect.ts";
import { AccountLease } from "../../src/dispatch.ts";
import { productToolbox } from "../../src/product.ts";
import { followRegistry, layerRegistryRecipes } from "../../src/registry.ts";
import { callAction, childTarget, type FixtureOptions, platformAt, runDaemon, scriptedLease, seedAccounts, testEndpoint } from "../platform-engine.ts";
import { enrolmentWith, inRegistry } from "../registered-accounts.ts";
import { standInRegistry } from "../stand-in-registry.ts";
import { endsBefore, scratch } from "./folder.ts";
import { bridge, target } from "./library.ts";
import { type Plan, planIn } from "./reporting-bridge.ts";
import { inFile, savedAt, type Session, sessionInFile, twoFormats } from "./saved.ts";
import { appOf, type EntryOptions, isAlive, linesOf, placeOf, programWith } from "./worker.ts";

export type BridgedOptions = {
  readonly integrations?: ReadonlyArray<string>;
  readonly entry?: EntryOptions;
  readonly saved?: Session;
  readonly declared?: OwnBridges["declared"];
  readonly development?: boolean;
  readonly folders?: Readonly<Record<string, string>>;
  readonly browser?: Partial<AccountLease["Service"]>;
  readonly browserEnds?: Effect.Effect<void>;
  readonly home?: string;
  readonly restartMillis?: number;
  readonly plans?: ReadonlyArray<Partial<Plan>>;
  readonly postedAt?: number;
  readonly paused?: ReadonlyArray<number>;
  readonly fixtureAt?: (root: string) => FixtureOptions;
  readonly heldRetry?: Duration.Duration;
};

export const probeDeclared: Declared = { ...chatBridge.capabilities, accounts: "several", signIn: { pages: [], schemes: [] }, state: twoFormats, deliveries: [] };

export const reportingDeclared: Declared = { ...probeDeclared, deliveries: [{ scope: "account", changeKinds: ["MessageCreated"], delivery: "checkpointed" }] };

export const forgettingDeclared: Declared = { ...probeDeclared, deliveries: [{ scope: "account", changeKinds: ["MessageCreated"], delivery: "acknowledged_early" }] };

type Inside = { readonly connects: Connects; readonly person: PersonSteps; readonly connections: BridgeConnections; readonly lease: AccountLease["Service"]; readonly candidates: Candidates["Service"] };

export const bridgedEngine = async ({ integrations = [bridge], entry = {}, saved, declared = { [bridge]: probeDeclared }, development = false, folders = {}, browser = {}, browserEnds = Effect.void, home, restartMillis, plans = [], postedAt, paused = [], fixtureAt = () => ({}), heldRetry = Duration.seconds(30) }: BridgedOptions = {}) => {
  const root = scratch("bridged");
  const { release } = await placeOf([appOf("export default () => null;")], {}, root);
  const notes = scratch("bridged-notes");
  const [mark, starts] = [path.join(notes, "mark"), path.join(notes, "starts")];
  for (const [name, source] of Object.entries(folders)) {
    mkdirSync(path.join(root, "folder-bridges", name), { recursive: true });
    writeFileSync(path.join(root, "folder-bridges", name, "bridge.ts"), source);
    writeFileSync(path.join(root, "folder-bridges", name, "capabilities.json"), JSON.stringify(capabilities));
  }
  const accounts = integrations.map(freshSelector);
  await inRegistry(root, (registry) => Effect.forEach(accounts, (account, at) => registry.enrol(account, integrations[at] ?? bridge, "several")));
  if (accounts.length > 0) await seedAccounts(root, accounts);
  const privateFolderOf = (account: string) => path.join(root, "bridge-accounts", Buffer.from(account).toString("hex"));
  plans.forEach((plan, at) => planIn(privateFolderOf(accounts[at] ?? ""), plan));
  await inRegistry(root, ({ apply }) => Effect.forEach(paused, (at) => apply(accounts[at] ?? "", { _tag: "Pause" })));
  if (saved !== undefined) {
    const disk = await savedAt(root, { accounts });
    await Promise.all(accounts.map((account) => disk.plant(account, saved)));
    await disk.close();
  }

  if (postedAt !== undefined) {
    await (await savedAt(root, { accounts })).close();
    for (const account of accounts) await inFile(root, account, (sql) => sql`INSERT INTO intake_post (request, thread, content, asked_at) VALUES ('w1', 'garden', '{}', ${postedAt})`);
  }

  const registry = standInRegistry(path.join(notes, "registry"));
  registry.publish([]);
  const inside = Promise.withResolvers<Inside>();
  const toolbox = Effect.tap(productToolbox, () =>
    Effect.gen(function* () {
      inside.resolve({ connects: yield* Connects, person: yield* PersonSteps, connections: yield* BridgeConnections, lease: Option.getOrThrow(yield* Effect.serviceOption(AccountLease)), candidates: Option.getOrThrow(yield* Effect.serviceOption(Candidates)) });
    }),
  );
  const own: OwnBridges = { lock: release.lock, target, admits: (id) => id === bridge, program: programWith({ mark, starts, bridge: "probe", ...entry }), declared, ...(restartMillis === undefined ? {} : { restartMillis }) };
  const browserLease = { ...scriptedLease((account) => Effect.fail(new SessionUnavailable({ account }))).lease, ...browser };
  const enrolment = Layer.mergeAll(enrolmentWith(browserLease), layerRegistryRecipes(root), Layer.effectDiscard(Effect.addFinalizer(() => browserEnds)));
  const endpoint = home === undefined ? testEndpoint(scratch("bridged-endpoint")) : childTarget(home);
  const engine = runDaemon(platformAt(root, fixtureAt(root)).place, endpoint, undefined, enrolment, undefined, followRegistry, registry.shell, undefined, toolbox, Layer.mergeAll(Layer.succeed(OwnBridges)(own), Layer.succeed(Development)(development), Layer.succeed(HeldRetry)(heldRetry)));

  let stopping: Promise<unknown> | undefined;
  const stop = () => (stopping ??= engine.stop());
  const pids = () => linesOf(starts).map(Number);
  const running = () => pids().filter(isAlive);
  endsBefore(root, async () => {
    await stop();
    for (const pid of running()) process.kill(pid, "SIGKILL");
  });
  await Promise.race([engine.announced, engine.exit]);
  const { connects, person, connections, lease, candidates } = await Promise.race([inside.promise, engine.exit.then(() => Promise.reject(new Error(`The engine ended at its start: ${engine.logs.join("\n")}`)))]);

  const refresh = async () => Schema.decodeUnknownSync(Schema.toType(RegistryShown))(await callAction(endpoint, "integration refresh", {}));
  const act = (name: "account pause" | "account resume" | "account disconnect", account: string) => callAction(endpoint, name, { account });
  return { root, endpoint, accounts, registry, refresh, act, connections, lease, candidates, stop, pids, running, connects, person, logs: engine.logs, sessionOf: (account: string) => sessionInFile(root, account), notes: () => linesOf(mark), privateFolderOf };
};
