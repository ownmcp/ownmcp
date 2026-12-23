import { Database } from "bun:sqlite";
import { randomInt } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { CatalogError } from "@ownmcp/contracts/errors";
import { type Account, type AccountEvent, firstConnection, next, type Step } from "@ownmcp/core/account";
import { nodeHost } from "@ownmcp/mirror/storage";
import { Context, Effect, Layer, Result, Stream, SubscriptionRef } from "effect";
import { AccountSource, type Enrolled, type Known } from "./accounts.ts";
import { mirrorLayout } from "./daemon.ts";
import { system } from "./system.ts";

export type Registered = { readonly account: string; readonly integration: string; readonly number: number; readonly placement: string; readonly held: Account | undefined };

export type AccountLimit = "one" | "several";

export type Publication =
  | { readonly _tag: "Done"; readonly account: string; readonly connection: number }
  | { readonly _tag: "Void"; readonly reason: "absent" | "exists" | "limit" | "number" }
  | { readonly _tag: "Unclear" };

type Absent = { readonly _tag: "Absent" };

export class AccountRegistry extends Context.Service<
  AccountRegistry,
  {
    readonly known: Effect.Effect<ReadonlyArray<Registered>, CatalogError>;
    readonly changes: Stream.Stream<ReadonlyArray<Registered>>;
    readonly enrol: (account: string, integration: string, limit: AccountLimit) => Effect.Effect<Publication>;
    readonly connect: (account: string, connection: number, limit: AccountLimit) => Effect.Effect<Publication>;
    readonly apply: (account: string, event: Exclude<AccountEvent, { readonly _tag: "Connect" }>) => Effect.Effect<Step | Absent, CatalogError>;
  }
>()("ownmcp/engine/AccountRegistry") {}

const refused: CatalogError = { _tag: "StoreRefused" };

const unclear: Publication = { _tag: "Unclear" };

const absent: Absent = { _tag: "Absent" };

const voided = (reason: Extract<Publication, { readonly _tag: "Void" }>["reason"]): Publication => ({ _tag: "Void", reason });

export const registryFile = (installation: string) => path.join(installation, "accounts.sqlite");

const alphabet = "0123456789abcdefghijklmnopqrstuvwxyz";

export const freshSelector = () => Array.from({ length: 12 }, () => alphabet.charAt(randomInt(alphabet.length))).join("");

const device = "device";

const version = 1;

const schema = `
  CREATE TABLE account (
    selector TEXT NOT NULL PRIMARY KEY CHECK (length(selector) = 12 AND selector NOT GLOB '*[^0-9a-z]*'),
    integration TEXT NOT NULL,
    number INTEGER NOT NULL CHECK (number > 0),
    connection INTEGER NOT NULL CHECK (connection > 0),
    state TEXT NOT NULL,
    signed_out INTEGER NOT NULL CHECK (signed_out IN (0, 1)),
    placement TEXT NOT NULL,
    UNIQUE (integration, number)
  ) STRICT;
  PRAGMA user_version = ${version};
`;

type Row = { readonly selector: string; readonly integration: string; readonly number: number; readonly connection: number; readonly state: string; readonly signed_out: number; readonly placement: string };

const states = { Active: "active", Paused: "paused", Disconnected: "disconnected" } as const;

const heldOf = ({ placement, state, connection, signed_out }: Row): Account | undefined => {
  if (placement !== device) return undefined;
  switch (state) {
    case states.Active:
      return { _tag: "Active", connection, signedOut: signed_out === 1 };
    case states.Paused:
      return { _tag: "Paused", connection, signedOut: signed_out === 1 };
    case states.Disconnected:
      return { _tag: "Disconnected", connection };
    default:
      return undefined;
  }
};

const columnsOf = (held: Account) => ({ connection: held.connection, state: states[held._tag], signedOut: held._tag !== "Disconnected" && held.signedOut ? 1 : 0 });

const emptyImage = () => {
  const db = new Database(":memory:");
  try {
    db.exec(schema);
    return db.serialize();
  } finally {
    db.close();
  }
};

const create = (file: string) => {
  const directory = path.dirname(file);
  const staged = `${file}.partial`;
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const descriptor = fs.openSync(staged, "w", 0o600);
  try {
    fs.writeFileSync(descriptor, emptyImage());
    fs.fsyncSync(descriptor);
  } finally {
    fs.closeSync(descriptor);
  }
  for (const side of ["-wal", "-shm", "-journal"]) fs.rmSync(`${file}${side}`, { force: true });
  fs.renameSync(staged, file);
  if (system !== "win32") nodeHost.syncDirectory(directory);
};

const openAt = (installation: string) => {
  const file = registryFile(installation);
  if ((fs.lstatSync(file, { throwIfNoEntry: false })?.size ?? 0) === 0) {
    if (fs.lstatSync(mirrorLayout(installation).fence, { throwIfNoEntry: false }) !== undefined) throw new Error("it is missing or empty beside the stores of this device");
    create(file);
  }
  const db = new Database(file, { readwrite: true, strict: true });
  try {
    db.exec("PRAGMA busy_timeout = 10000");
    const found = db.query<{ readonly user_version: number }, []>("PRAGMA user_version").get()?.user_version;
    if (found !== version) throw new Error(`it has version ${found}, and this engine reads version ${version}`);
    db.exec("PRAGMA journal_mode = WAL");
    db.exec("PRAGMA synchronous = FULL");
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
};

const reasonOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

const prepared = (db: Database) => {
  const all = db.query<Row, []>("SELECT * FROM account ORDER BY integration, number");
  const find = db.query<Row, [string]>("SELECT * FROM account WHERE selector = ?");
  const connectedOn = db.query<{ readonly held: number }, [string, string, string]>("SELECT count(*) AS held FROM account WHERE integration = ? AND state IN (?, ?)");
  const insert = db.query(
    "INSERT INTO account (selector, integration, number, connection, state, signed_out, placement) VALUES ($account, $integration, (SELECT coalesce(max(number), 0) + 1 FROM account WHERE integration = $integration), $connection, $state, $signedOut, $placement)",
  );
  const update = db.query("UPDATE account SET connection = $connection, state = $state, signed_out = $signedOut WHERE selector = $account");
  const read = (): ReadonlyArray<Registered> => all.all().map((row) => ({ account: row.selector, integration: row.integration, number: row.number, placement: row.placement, held: heldOf(row) }));
  return { find, connectedOn, insert, update, read, first: read() };
};

const registryOver = (db: Database) =>
  Effect.gen(function* () {
    const { find, connectedOn, insert, update, read, first } = yield* Effect.try({ try: () => prepared(db), catch: reasonOf });
    const rows = yield* SubscriptionRef.make<Result.Result<ReadonlyArray<Registered>, string>>(Result.succeed(first));
    const changing = <A>(work: () => A) =>
      Effect.uninterruptible(
        SubscriptionRef.modifyEffect(rows, () => Effect.sync(() => [Result.try(() => db.transaction(work).immediate()), Result.try({ try: read, catch: reasonOf })] as const)),
      );
    const full = (integration: string, limit: AccountLimit) => limit === "one" && (connectedOn.get(integration, states.Active, states.Paused)?.held ?? 0) > 0;
    const publishing = (work: () => Publication) => Effect.map(changing(work), Result.getOrElse(() => unclear));
    return AccountRegistry.of({
      known: Effect.flatMap(SubscriptionRef.get(rows), (held) => Effect.mapError(Effect.fromResult(held), () => refused)),
      changes: Stream.map(SubscriptionRef.changes(rows), Result.getOrElse(() => [])),
      enrol: (account, integration, limit) =>
        publishing(() => {
          if (find.get(account) !== null) return voided("exists");
          if (full(integration, limit)) return voided("limit");
          insert.run({ account, integration, placement: device, ...columnsOf(firstConnection) });
          return { _tag: "Done", account, connection: firstConnection.connection };
        }),
      connect: (account, connection, limit) =>
        publishing(() => {
          const row = find.get(account);
          const held = row === null ? undefined : heldOf(row);
          if (row === null || held === undefined) return voided("absent");
          const step = next(held, { _tag: "Connect", connection });
          if (step._tag !== "Moved") return voided("number");
          if (held._tag === "Disconnected" && full(row.integration, limit)) return voided("limit");
          update.run({ account, ...columnsOf(step.account) });
          return { _tag: "Done", account, connection: step.account.connection };
        }),
      apply: (account, event) =>
        Effect.flatMap(
          changing(() => {
            const row = find.get(account);
            const held = row === null ? undefined : heldOf(row);
            if (held === undefined) return absent;
            const step = next(held, event);
            if (step._tag === "Moved") update.run({ account, ...columnsOf(step.account) });
            return step;
          }),
          (answer) => Effect.mapError(Effect.fromResult(answer), () => refused),
        ),
    });
  });

const stateOf = (held: Account | undefined): Known["state"] => {
  if (held === undefined) return "unsupported";
  switch (held._tag) {
    case "Active":
      return held.signedOut ? "signedOut" : "active";
    case "Paused":
      return "paused";
    case "Disconnected":
      return "disconnected";
  }
};

const enrolledIn = (rows: ReadonlyArray<Registered>) =>
  rows.flatMap(({ account, integration, held }): ReadonlyArray<Enrolled> => (held === undefined || held._tag === "Disconnected" ? [] : [{ account, integration, paused: held._tag === "Paused", bindings: [] }]));

export const layerRegistered = Layer.effect(AccountSource)(
  Effect.map(AccountRegistry, ({ known, changes }) =>
    AccountSource.of({
      device: "",
      known: Effect.map(known, (rows) => rows.map(({ account, integration, number, placement, held }) => ({ account, integration, number, placement, state: stateOf(held) }))),
      current: Effect.map(Effect.orElseSucceed(known, () => []), enrolledIn),
      changes: Stream.changes(Stream.map(changes, enrolledIn)),
    }),
  ),
);

const unread = AccountRegistry.of({
  known: Effect.fail(refused),
  changes: Stream.make([]),
  enrol: () => Effect.succeed(unclear),
  connect: () => Effect.succeed(unclear),
  apply: () => Effect.fail(refused),
});

export const layerAccountRegistry = (installation: string) =>
  Layer.effect(AccountRegistry)(
    Effect.acquireRelease(Effect.try({ try: () => openAt(installation), catch: reasonOf }), (db) => Effect.sync(() => db.close())).pipe(
      Effect.flatMap(registryOver),
      Effect.catch((reason) => Effect.as(Effect.logWarning(`The accounts in ${registryFile(installation)} cannot be read, so no account is active: ${reason}.`), unread)),
    ),
  );
