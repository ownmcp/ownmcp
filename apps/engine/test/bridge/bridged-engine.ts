import { onTestFinished } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { RegistryShown } from "@ownmcp.dev/contracts/grant";
import { SessionUnavailable } from "@ownmcp.dev/core/executor";
import { Effect, Layer, Option, Schema } from "effect";
import { freshSelector } from "../../src/account-registry.ts";
import { BridgeConnections } from "../../src/bridge/host.ts";
import { Development, OwnBridges } from "../../src/bridge/own-bridges.ts";
import { memoryKeeper } from "../../src/bridge/session.ts";
import { Candidates } from "../../src/candidates.ts";
import { AccountLease } from "../../src/dispatch.ts";
import { productToolbox } from "../../src/product.ts";
import { followRegistry, layerRegistryRecipes } from "../../src/registry.ts";
import { scratch } from "../harness.ts";
import { callAction, platformAt, runDaemon, scriptedLease, seedAccounts, testEndpoint } from "../platform-engine.ts";
import { enrolmentWith, inRegistry } from "../registered-accounts.ts";
import { standInRegistry } from "../stand-in-registry.ts";
import { bridge, target } from "./library.ts";
import { appOf, type EntryOptions, isAlive, linesOf, placeOf, programWith } from "./worker.ts";

export type BridgedOptions = {
  readonly integrations?: ReadonlyArray<string>;
  readonly entry?: EntryOptions;
  readonly saved?: ReadonlyMap<string, Uint8Array>;
  readonly development?: boolean;
  readonly folders?: Readonly<Record<string, string>>;
  readonly browser?: Partial<AccountLease["Service"]>;
  readonly browserEnds?: Effect.Effect<void>;
};

type Inside = { readonly connections: BridgeConnections; readonly lease: AccountLease["Service"]; readonly candidates: Candidates["Service"] };

export const bridgedEngine = async ({ integrations = [bridge], entry = {}, saved = new Map(), development = false, folders = {}, browser = {}, browserEnds = Effect.void }: BridgedOptions = {}) => {
  const root = scratch("bridged");
  const { release } = await placeOf([appOf("export default () => null;")], {}, root);
  const notes = scratch("bridged-notes");
  const [mark, starts] = [path.join(notes, "mark"), path.join(notes, "starts")];
  for (const [name, source] of Object.entries(folders)) {
    mkdirSync(path.join(root, "folder-bridges", name), { recursive: true });
    writeFileSync(path.join(root, "folder-bridges", name, "bridge.ts"), source);
  }
  const accounts = integrations.map(freshSelector);
  await inRegistry(root, (registry) => Effect.forEach(accounts, (account, at) => registry.enrol(account, integrations[at] ?? bridge, "several")));
  await seedAccounts(root, accounts);

  const registry = standInRegistry(path.join(notes, "registry"));
  registry.publish([]);
  const inside = Promise.withResolvers<Inside>();
  const toolbox = Effect.tap(productToolbox, () =>
    Effect.gen(function* () {
      inside.resolve({ connections: yield* BridgeConnections, lease: Option.getOrThrow(yield* Effect.serviceOption(AccountLease)), candidates: Option.getOrThrow(yield* Effect.serviceOption(Candidates)) });
    }),
  );
  const own: OwnBridges = { lock: release.lock, target, admits: (id) => id === bridge, program: programWith({ mark, starts, bridge: "probe", ...entry }), openSession: () => memoryKeeper(saved).keeper };
  const browserLease = { ...scriptedLease((account) => Effect.fail(new SessionUnavailable({ account }))).lease, ...browser };
  const enrolment = Layer.mergeAll(enrolmentWith(browserLease), layerRegistryRecipes(root), Layer.effectDiscard(Effect.addFinalizer(() => browserEnds)));
  const endpoint = testEndpoint(scratch("bridged-endpoint"));
  const engine = runDaemon(platformAt(root).place, endpoint, undefined, enrolment, undefined, followRegistry, registry.shell, undefined, toolbox, Layer.merge(Layer.succeed(OwnBridges)(own), Layer.succeed(Development)(development)));

  let stopping: Promise<unknown> | undefined;
  const stop = () => (stopping ??= engine.stop());
  const pids = () => linesOf(starts).map(Number);
  const running = () => pids().filter(isAlive);
  onTestFinished(async () => {
    await stop();
    for (const pid of running()) process.kill(pid, "SIGKILL");
  });
  await Promise.race([engine.announced, engine.exit]);
  const { connections, lease, candidates } = await Promise.race([inside.promise, engine.exit.then(() => Promise.reject(new Error(`The engine ended at its start: ${engine.logs.join("\n")}`)))]);

  const refresh = async () => Schema.decodeUnknownSync(Schema.toType(RegistryShown))(await callAction(endpoint, "integration refresh", {}));
  const act = (name: "account pause" | "account resume" | "account disconnect", account: string) => callAction(endpoint, name, { account });
  const privateFolderOf = (account: string) => path.join(root, "bridge-accounts", Buffer.from(account).toString("hex"));
  return { root, accounts, registry, refresh, act, connections, lease, candidates, stop, pids, running, logs: engine.logs, notes: () => linesOf(mark), privateFolderOf };
};
