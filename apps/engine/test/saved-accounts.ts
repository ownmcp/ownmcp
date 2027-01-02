import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync, writeSync } from "node:fs";
import path from "node:path";
import type { DataClass } from "@ownmcp.dev/contracts/account-data";
import type { CatalogError } from "@ownmcp.dev/contracts/errors";
import type { Journal } from "@ownmcp.dev/core/journal";
import { accountLayout, type ProcessTable } from "@ownmcp.dev/browser/profile";
import type { CaptureOwner, Fence, Person } from "@ownmcp.dev/mirror/fence";
import type { StoreState } from "@ownmcp.dev/mirror/credential";
import { Context, Duration, Effect, Exit, Layer, Logger, Result, Scope } from "effect";
import { AccountData, HeldRetry, layerAccountData } from "../src/account-data.ts";
import { EraserTable } from "../src/account-erasers.ts";
import { layerAccountTurns } from "../src/account-lifecycle.ts";
import { layerAccountRegistry, layerRegistered } from "../src/account-registry.ts";
import { AccountTurns } from "../src/account-turns.ts";
import { type AccountLimit, AccountRegistry, AccountSource } from "../src/accounts.ts";
import { Mirror } from "../src/daemon.ts";
import { Connects } from "../src/connect.ts";
import { AccountLease } from "../src/dispatch.ts";
import { mirrorLayout } from "../src/mirror-layout.ts";
import { DeviceJournal, DeviceStores, FenceStore } from "../src/platform.ts";
import { AgingTimes, layerRecordingAge } from "../src/recording-age.ts";
import { layerSavedAccounts, type Prepared, SavedAccounts } from "../src/saved-accounts.ts";
import { fileCredentials, keyFile, loaded, marker, markerBody, markerId, nativeCarrier } from "./mirror-start.ts";
import { type FixtureOptions, fixtureRecipes, integration, platformAt, recipesFrom, scriptedLease } from "./platform-engine.ts";

export type Seams = {
  readonly fixture?: FixtureOptions;
  readonly registry?: (registry: AccountRegistry) => AccountRegistry;
  readonly stores?: (stores: DeviceStores["Service"]) => DeviceStores["Service"];
  readonly table?: ProcessTable;
  readonly retry?: Duration.Duration;
  readonly aging?: Context.Service.Shape<typeof AgingTimes>;
  readonly lease?: Layer.Layer<AccountLease, never, AccountSource | FenceStore>;
  readonly repairs?: Connects["repairs"];
};

export const siteScope = { recipe: integration, origin: "https://site.example", selector: "/account/id", probe: "the probe of the site" };

export const personOf = (subject: string): Person => ({ scope: siteScope, sameId: [], subject, bindings: [{ origin: siteScope.origin, subject }] });

const noProcesses: ProcessTable = Effect.succeed([]);

export const engineAt = async (root: string, seams: Seams = {}) => {
  const logs: Array<string> = [];
  const registry = Layer.effect(AccountRegistry)(Effect.map(AccountRegistry, seams.registry ?? ((held) => held))).pipe(Layer.provide(layerAccountRegistry(root)));
  const stores = Layer.effect(DeviceStores)(Effect.map(DeviceStores, seams.stores ?? ((held) => held)));
  const { lease } = scriptedLease(() => Effect.die(new Error("No account of this test calls its site.")));
  const connects = Connects.defaultValue();
  const layer = Layer.merge(layerAccountData, layerRecordingAge).pipe(
    Layer.provideMerge(layerSavedAccounts(root, seams.table ?? noProcesses)),
    Layer.provideMerge(layerAccountTurns),
    Layer.provideMerge(Layer.merge(stores, seams.lease ?? Layer.succeed(AccountLease)(lease))),
    Layer.provideMerge(layerRegistered),
    Layer.provide(recipesFrom(fixtureRecipes)),
    Layer.provideMerge(platformAt(root, seams.fixture).platform),
    Layer.provideMerge(registry),
    Layer.provideMerge(Layer.succeed(EraserTable)(seams.table ?? noProcesses)),
    Layer.provideMerge(Layer.succeed(Connects)({ ...connects, repairs: seams.repairs ?? connects.repairs })),
    Layer.provideMerge(Layer.succeed(AgingTimes)(seams.aging ?? AgingTimes.defaultValue())),
    Layer.provideMerge(Layer.succeed(HeldRetry)(seams.retry ?? Duration.seconds(30))),
    Layer.provideMerge(Logger.layer([Logger.make(({ message }) => void logs.push(String(message)))])),
  );
  const scope = Effect.runSync(Scope.make());
  const context = await Effect.runPromise(Scope.provide(Layer.build(layer), scope));
  const run = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(Effect.provideContext(effect, context));
  const saved = Context.get(context, SavedAccounts);
  const fence = Context.get(context, FenceStore);
  const mirror = () => run(Context.get(context, Mirror).current);
  const inFence = <A>(work: (held: Fence) => Effect.Effect<A, unknown>) => run(fence.use(work));
  const statusOf = async (account: string): Promise<StoreState | "unavailable"> => {
    const state = await mirror();
    return state._tag === "Started" ? state.handles.status(account) : "unavailable";
  };
  const messageIn = async (account: string) => {
    const state = await mirror();
    if (state._tag !== "Started") return undefined;
    const exit = await run(Effect.exit(state.handles.borrow(account, ({ mirror }) => mirror.get("message", markerId(account)))));
    return Exit.isSuccess(exit) ? (exit.value?.body ?? "no message") : "refused";
  };
  const store = async (account: string) => {
    const state = await mirror();
    if (state._tag !== "Started") throw new Error(`The mirror is ${state._tag}.`);
    await run(state.handles.borrow(account, ({ mirror }) => mirror.put(marker(account))));
  };
  const rows = () => inFence((held) => Effect.all({ identities: held.identities, candidates: held.candidates, removals: held.removals, lifetimes: held.lifetimes }));
  const swept = async (over: () => boolean = () => false) => {
    const kept = () => logs.filter((line) => line.startsWith("The files of an ended sign-in stay")).length;
    for (const deadline = Date.now() + 5_000; Date.now() < deadline && !over() && (await mirror())._tag === "Started"; await Bun.sleep(1)) {
      const { removals } = await rows();
      if (removals.length <= kept()) return;
    }
  };
  const captures = async () => {
    const state = await mirror();
    if (state._tag !== "Started") throw new Error(`The mirror is ${state._tag}.`);
    return state.captures;
  };
  const record = async (owner: CaptureOwner) => {
    const { open } = await captures();
    return run(Effect.scoped(Effect.flatMap(open(owner), (recording) => Effect.as(Effect.andThen(recording.action({ kind: "wait", target: loaded }), recording.end), recording.id))));
  };
  const recorded = async (owner: CaptureOwner) => (await run((await captures()).list(owner))).map(({ id }) => id);
  let closing: Promise<void> | undefined;
  const publish = (prepared: Prepared, subject: string, limit: AccountLimit = "several") => run(saved.publish(prepared, personOf(subject), limit));
  return {
    logs,
    run,
    saved,
    erase: (account: string, classes: ReadonlyArray<DataClass>) => run(Context.get(context, AccountData).erase(account, classes)),
    captures,
    record,
    recorded,
    eraseCaptures: (owner: CaptureOwner) => run(Context.get(context, AccountData).eraseCaptures(owner)),
    captureOwners: () => run(Context.get(context, AccountData).captureOwners),
    journal: <A>(work: (journal: Journal) => Effect.Effect<A, unknown>) => run(Context.get(context, DeviceJournal).use(work)),
    registry: Context.get(context, AccountRegistry),
    turns: Context.get(context, AccountTurns),
    source: Context.get(context, AccountSource),
    stores: Context.get(context, DeviceStores),
    lease: Context.get(context, AccountLease),
    mirror,
    inFence,
    rows,
    statusOf,
    messageIn,
    store,
    swept,
    publish,
    settle: (account: string) => run(Effect.result(saved.inSettledTurn(account, Effect.void))).then(Result.match({ onSuccess: () => "settled", onFailure: ({ _tag }) => _tag })),
    known: () => run(Context.get(context, AccountRegistry).known),
    disconnect: (account: string) => run(Context.get(context, AccountTurns).disconnect(account)),
    close: () => (closing ??= Effect.runPromise(Scope.close(scope, Exit.void))),
  };
};

export type Engine = Awaited<ReturnType<typeof engineAt>>;

const cookiesIn = (root: string, folder: string) => path.join(accountLayout(root, folder).profile, "Cookies");

export const signIn = (root: string, folder: string, subject: string) => {
  mkdirSync(accountLayout(root, folder).profile, { recursive: true });
  writeFileSync(cookiesIn(root, folder), subject);
};

export const signedInAs = (root: string, folder: string) => (existsSync(cookiesIn(root, folder)) ? readFileSync(cookiesIn(root, folder), "utf8") : undefined);

export const prepareFor = async (root: string, engine: Engine, subject: string) => {
  const prepared = await engine.run(engine.saved.prepare(integration));
  signIn(root, prepared.folder, subject);
  return prepared;
};

export const connect = async (root: string, engine: Engine, subject: string) => {
  const prepared = await prepareFor(root, engine, subject);
  const published = await engine.publish(prepared, subject);
  if (published._tag !== "Connected") throw new Error(`The publication ended with ${published._tag}.`);
  await engine.store(published.account);
  return published.account;
};

const namesIn = (directory: string) => (existsSync(directory) ? readdirSync(directory).toSorted() : []);

export const foldersIn = (root: string) => namesIn(path.join(root, "browser")).map((name) => Buffer.from(name, "hex").toString("utf8"));

export const storesIn = (root: string) => namesIn(mirrorLayout(root).root);

export const filledStoresIn = (root: string) => storesIn(root).filter((account) => readdirSync(mirrorLayout(root).directoryOf(account), { recursive: true, withFileTypes: true }).some((entry) => entry.isFile()));

export const keysIn = (root: string) => [...new Set(namesIn(path.join(root, "keys")).flatMap((name) => /^mirror-(.+)-[^-]+\.key$/.exec(name)?.[1] ?? []))].toSorted();

const kinds = { Account: "account", Site: "site" } as const;

export const recordingsIn = (root: string, tag: CaptureOwner["_tag"] = "Account") => namesIn(path.join(mirrorLayout(root).captures, kinds[tag]));

export const recordingKeysIn = (root: string, tag: CaptureOwner["_tag"] = "Account") => namesIn(path.join(root, "keys", `capture-${kinds[tag]}`)).map((name) => name.replace(/-[^-]+\.key$/u, ""));

export const inFenceFile = (root: string, text: string) => {
  const connection = nativeCarrier.openExisting(mirrorLayout(root).fence, new Uint8Array(readFileSync(keyFile(root, { purpose: "journal", account: "fence", generation: "0" }))));
  const statement = nativeCarrier.prepare(connection, text);
  const values = nativeCarrier.values(statement);
  nativeCarrier.finalize(statement);
  nativeCarrier.close(connection);
  return values;
};

export { markerBody };

export type Cut = "killBefore" | "killAfter" | "refuse" | "unclearDone" | "unclearVoid";

const storeLocked: CatalogError = { _tag: "StoreLocked" };

const isWrite = (statement: string) => /^\s*(?:INSERT|UPDATE|DELETE)\b/i.test(statement);

export const cutting = (root: string, plan: ReadonlyMap<number, Cut>) => {
  const { fence } = mirrorLayout(root);
  const points: Array<string> = [];
  let dead = false;
  let within = false;
  let written = false;
  const next = (name: string): Cut | "dead" | "none" => {
    if (dead) return "dead";
    const cut = plan.get(points.length) ?? "none";
    points.push(cut === "none" ? name : `${name}: ${cut}`);
    if (cut === "killBefore" || cut === "killAfter") dead = true;
    return cut;
  };
  const killed = Effect.die(new Error("The process is gone."));
  const at = <A, E>(name: string, work: Effect.Effect<A, E>, refusal: Effect.Effect<A, E>, unclear = refusal) =>
    Effect.suspend(() => {
      switch (next(name)) {
        case "none":
          return work;
        case "dead":
        case "killBefore":
          return killed;
        case "killAfter":
          return Effect.andThen(Effect.exit(work), killed);
        case "refuse":
          return refusal;
        case "unclearDone":
          return Effect.andThen(work, unclear);
        case "unclearVoid":
          return unclear;
      }
    });
  const credentials = fileCredentials(root);
  const seams: Seams = {
    fixture: {
      credentials: { ...credentials, remove: (ref) => at("the key", credentials.remove(ref), Effect.succeed({ _tag: "Unavailable", cause: "Denied" })) },
      executed: (file, statement) => {
        if (file !== fence) return;
        if (statement.startsWith("BEGIN")) [within, written] = [true, false];
        if (statement === "ROLLBACK") within = false;
        if (!isWrite(statement)) return;
        written = true;
        if (within) return;
        const cut = next("a write of the fence");
        if (cut !== "none" && cut !== "killAfter" && cut !== "unclearDone") throw new Error("The write of the fence failed.");
      },
      commit: (file) => {
        if (file !== fence) return undefined;
        within = false;
        if (!written) return undefined;
        written = false;
        const cut = next("a transaction of the fence");
        if (cut === "none") return undefined;
        return cut === "killAfter" || cut === "unclearDone" ? "after" : "before";
      },
    },
    registry: (held) => ({
      ...held,
      enrol: (...given) => at("the registry", held.enrol(...given), Effect.succeed({ _tag: "Void", reason: "limit" }), Effect.succeed({ _tag: "Unclear" })),
      connect: (...given) => at("the registry", held.connect(...given), Effect.succeed({ _tag: "Void", reason: "limit" }), Effect.succeed({ _tag: "Unclear" })),
    }),
    stores: (held) => ({
      ...held,
      create: (...given) => at("the new store", held.create(...given), Effect.fail(storeLocked)),
      connect: (...given) => at("the opened store", held.connect(...given), Effect.fail(storeLocked)),
      remove: (row) => at("the store files", held.remove(row), Effect.fail(storeLocked)),
    }),
    table: at("the browser folder", noProcesses, Effect.die(new Error("The folder is held."))),
  };
  return { seams, points, dead: () => dead };
};

if (import.meta.main) {
  const [root, halt] = Bun.argv.slice(2);
  if (root === undefined || (halt !== "before" && halt !== "after")) process.exit(2);
  const kill = Effect.sync(() => {
    writeSync(1, `killed ${halt} the registry\n`);
    process.kill(process.pid, "SIGKILL");
  });
  const engine = await engineAt(root, {
    registry: (held) => ({ ...held, enrol: (...given) => (halt === "before" ? Effect.andThen(kill, held.enrol(...given)) : Effect.tap(held.enrol(...given), () => kill)) }),
  });
  await engine.publish(await prepareFor(root, engine, "bob"), "bob");
  await engine.close();
}
