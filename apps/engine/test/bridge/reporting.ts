import path from "node:path";
import { BridgeEvent } from "@ownmcp.dev/bridge-sdk/connect";
import { HistoryAnswer } from "@ownmcp.dev/bridge-sdk/history";
import { RouteId } from "@ownmcp.dev/bridge-sdk/identity";
import type { Lifetime } from "@ownmcp.dev/mirror/lifetime";
import type { Mirror } from "@ownmcp.dev/mirror/mirror";
import { Effect, Exit, Layer, Logger, References, Schema, Scope } from "effect";
import type { SqlClient } from "effect/sql";
import type { BridgeNews, Intake } from "../../src/bridge/intake-commit.ts";
import { makePool, type PoolOptions } from "../../src/bridge/pool.ts";
import type { BridgeCalls } from "../../src/bridge/remote.ts";
import { savedIntake } from "../../src/bridge/saved-intake.ts";
import { memoryKeeper } from "../../src/bridge/session.ts";
import { account as reported, confirmedEarly, inspected } from "./intake-desk.ts";
import { bridge, releaseOf } from "./library.ts";
import { type Plan, planIn } from "./reporting-bridge.ts";
import { savedAt, type SavedOptions } from "./saved.ts";
import { appOf, linesOf, placeAt, placeOf, programWith } from "./worker.ts";

const { id: account } = reported;

const packages = [appOf("export default () => null;")] as const;

const directoryIn = (root: string) => path.join(root, "private");

const notesIn = (root: string) => path.join(root, "notes");

export const plans = (root: string, plan: Partial<Plan>) => planIn(directoryIn(root), plan);

export const reportingPlace = async (root: string, plan: Partial<Plan> = {}) => {
  await placeOf(packages, {}, root);
  plans(root, plan);
};

export const notes = (root: string) => linesOf(notesIn(root));

const encodeEvents = Schema.encodeSync(Schema.Array(BridgeEvent));

const encodeAnswer = Schema.encodeSync(Schema.Struct({ events: Schema.Array(BridgeEvent), answer: HistoryAnswer }));

export type ReportingOptions = Pick<SavedOptions, "carrier"> &
  Pick<PoolOptions, "limits" | "restartMillis"> & {
    readonly rule?: Plan["rule"];
    readonly around?: (intake: Intake) => Intake;
    readonly aroundStore?: (mirror: Mirror) => Mirror;
  };

export const reportingEngine = async (root: string, { rule = "checkpointed", around = (intake) => intake, aroundStore, carrier, restartMillis = 600_000, limits }: ReportingOptions = {}) => {
  const starts = path.join(root, "starts");
  const saved = await savedAt(root, { accounts: [account], ...(carrier === undefined ? {} : { carrier }) });
  const lifetimes = new WeakMap<Lifetime, Lifetime>();
  const changed = (lifetime: Lifetime) => {
    if (aroundStore === undefined) return lifetime;
    const known = lifetimes.get(lifetime) ?? { ...lifetime, mirror: aroundStore(lifetime.mirror) };
    lifetimes.set(lifetime, known);
    return known;
  };
  const borrow: typeof saved.handles.borrow = (id, use) => saved.handles.borrow(id, (lifetime) => use(changed(lifetime)));
  const logs: Array<string> = [];
  const logger = Layer.merge(Logger.layer([Logger.make(({ message, cause }) => void logs.push(`${String(message)}${cause.reasons.length === 0 ? "" : JSON.stringify(cause)}`))]), Layer.succeed(References.MinimumLogLevel)("All"));
  const scope = Scope.makeUnsafe();
  const { keeper } = memoryKeeper();
  const declared = rule === "checkpointed" ? reported : confirmedEarly;
  const pool = await Effect.runPromise(
    Scope.provide(
      makePool({
        library: placeAt(root, releaseOf(packages)).worker.library,
        workingFolders: path.join(root, "working"),
        program: programWith({ bridge: "reporting", mark: notesIn(root), starts }),
        admits: (id) => id === bridge,
        restartMillis,
        ...(limits === undefined ? {} : { limits }),
        accountOf: () =>
          Effect.sync(() => ({
            bridge,
            route: RouteId.make("linked"),
            folders: { directory: directoryIn(root), assets: root },
            keeper,
            intake: around(savedIntake({ borrow, account: declared, journal: { fenceOf: () => Effect.succeed(0) } })),
          })),
      }),
      scope,
    ),
  );
  const use = <A, E>(call: (connection: BridgeCalls) => Effect.Effect<A, E>) => Effect.runPromise(Effect.scoped(Effect.flatMap(pool.connection(account), call)).pipe(Effect.provide(logger)));
  const asks = (name: string, input: Schema.Json) =>
    use(({ operations }) => {
      const own = operations?.[name];
      return own?.effect === "read" ? own.run(input) : Effect.die(new Error(`no read ${name}`));
    });
  const inStore = <A>(read: (sql: SqlClient.SqlClient) => Effect.Effect<A, unknown>) => saved.run(saved.handles.borrow(account, ({ sql }) => read(sql)));
  let ending: Promise<void> | undefined;
  return {
    pool,
    use,
    logs,
    starts: Effect.runPromise(Effect.ignore(Effect.scoped(pool.connection(account))).pipe(Effect.provide(logger))),
    pids: () => linesOf(starts).map(Number),
    settles: () => asks("echo", null),
    tell: (...news: ReadonlyArray<BridgeNews>) => asks("tell", encodeEvents(news) as Schema.Json),
    prepares: (answer: HistoryAnswer, ...events: ReadonlyArray<BridgeNews>) => asks("prepare", encodeAnswer({ events, answer }) as Schema.Json),
    held: () => inStore((sql) => inspected(sql).held),
    lost: () => inStore((sql) => inspected(sql).lost),
    ranges: () => inStore((sql) => inspected(sql).ranges),
    waiting: () => inStore((sql) => Effect.map(sql<{ readonly request: string; readonly sent: number }>`SELECT request, sent FROM intake_post ORDER BY request`, (rows) => rows.map(({ request, sent }) => `${request} ${sent}`))),
    columns: (text: string) => inStore((sql) => inspected(sql).columns(text)),
    close: () =>
      (ending ??= (async () => {
        await Effect.runPromise(Scope.close(scope, Exit.void));
        await saved.close();
      })()),
  };
};

export type ReportingEngine = Awaited<ReturnType<typeof reportingEngine>>;
