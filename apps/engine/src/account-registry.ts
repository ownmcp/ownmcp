import { Database } from "bun:sqlite";
import { randomInt } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { CatalogError } from "@ownmcp/contracts/errors";
import { type Account, type AccountEvent, firstConnection, next, type Step } from "@ownmcp/core/account";
import type { AccountIdentity } from "@ownmcp/mirror/fence";
import { nodeHost } from "@ownmcp/mirror/storage";
import { Effect, Layer, Option, Result, Stream, SubscriptionRef } from "effect";
import { type Absent, type AccountLimit, AccountRegistry, AccountSource, type Enrolled, type Publication, type Recorded, type Registered, stateOf, unreadRegistry } from "./accounts.ts";
import { mirrorLayout } from "./mirror-layout.ts";
import { FenceStore } from "./platform.ts";
import { system } from "./system.ts";

const refused: CatalogError = { _tag: "StoreRefused" };

const unclear: Publication = { _tag: "Unclear" };

const absent: Absent = { _tag: "Absent" };

const voided = (reason: Extract<Publication, { readonly _tag: "Void" }>["reason"]): Publication => ({ _tag: "Void", reason });

export const registryFile = (installation: string) => path.join(installation, "accounts.sqlite");

const alphabet = "0123456789abcdefghijklmnopqrstuvwxyz";

export const freshSelector = () => Array.from({ length: 12 }, () => alphabet.charAt(randomInt(alphabet.length))).join("");

const device = "device";

const version = 2;

const firstSchema = `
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
  PRAGMA user_version = 1;
`;

const secondSchema = `
  ALTER TABLE account ADD COLUMN checkpoint INTEGER NOT NULL DEFAULT 0 CHECK (checkpoint IN (0, 1));
  ALTER TABLE account ADD COLUMN unauthorized_at INTEGER;
  PRAGMA user_version = ${version};
`;

type Row = { readonly selector: string; readonly integration: string; readonly number: number; readonly connection: number; readonly state: string; readonly signed_out: number; readonly placement: string; readonly checkpoint: number; readonly unauthorized_at: number | null };

const states = { Active: "active", Paused: "paused", Disconnected: "disconnected", Deleting: "deleting", Erased: "erased" } as const;

const signsOf = ({ signed_out, checkpoint, unauthorized_at }: Row) => ({ signedOut: signed_out === 1, checkpoint: checkpoint === 1, unauthorizedAt: unauthorized_at ?? undefined });

const heldOf = (row: Row): Account | undefined => {
  const { placement, state, connection } = row;
  if (placement !== device) return undefined;
  switch (state) {
    case states.Active:
      return { _tag: "Active", connection, ...signsOf(row) };
    case states.Paused:
      return { _tag: "Paused", connection, ...signsOf(row) };
    case states.Disconnected:
      return { _tag: "Disconnected", connection };
    case states.Deleting:
      return { _tag: "Deleting", connection };
    case states.Erased:
      return { _tag: "Erased", connection };
    default:
      return undefined;
  }
};

const columnsOf = (held: Account) => ({ connection: held.connection, state: states[held._tag], signedOut: "signedOut" in held && held.signedOut ? 1 : 0, checkpoint: "checkpoint" in held && held.checkpoint ? 1 : 0, unauthorizedAt: ("unauthorizedAt" in held ? held.unauthorizedAt : undefined) ?? null });

const upgrade = (db: Database) => db.transaction(() => db.exec(secondSchema)).immediate();

const emptyImage = () => {
  const db = new Database(":memory:");
  try {
    db.exec(firstSchema);
    upgrade(db);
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
    if (found !== 1 && found !== version) throw new Error(`it has version ${found}, and this engine reads version ${version}`);
    db.exec("PRAGMA journal_mode = WAL");
    db.exec("PRAGMA synchronous = FULL");
    if (found === 1) upgrade(db);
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
    "INSERT INTO account (selector, integration, number, connection, state, signed_out, checkpoint, unauthorized_at, placement) VALUES ($account, $integration, (SELECT coalesce(max(number), 0) + 1 FROM account WHERE integration = $integration), $connection, $state, $signedOut, $checkpoint, $unauthorizedAt, $placement)",
  );
  const update = db.query("UPDATE account SET connection = $connection, state = $state, signed_out = $signedOut, checkpoint = $checkpoint, unauthorized_at = $unauthorizedAt WHERE selector = $account");
  const read = (): ReadonlyArray<Registered> => all.all().map((row) => ({ account: row.selector, integration: row.integration, number: row.number, placement: row.placement, held: heldOf(row) }));
  return { find, connectedOn, insert, update, read, first: read() };
};

const unmovedBy =
  (account: string, event: AccountEvent) =>
  (rows: ReadonlyArray<Registered>): Option.Option<Step> => {
    const held = rows.find((row) => row.account === account)?.held;
    const step = held === undefined || !("connection" in event) ? undefined : next(held, event);
    return Option.filter(Option.fromUndefinedOr(step), ({ _tag }) => _tag !== "Moved");
  };

const registryOver = (db: Database) =>
  Effect.gen(function* () {
    const { find, connectedOn, insert, update, read, first } = yield* Effect.try({ try: () => prepared(db), catch: reasonOf });
    const rows = yield* SubscriptionRef.make<Result.Result<ReadonlyArray<Registered>, string>>(Result.succeed(first));
    const changing = <A>(work: () => A, settled: (held: ReadonlyArray<Registered>) => Option.Option<A> = () => Option.none()) =>
      Effect.uninterruptible(
        SubscriptionRef.modifySomeEffect(rows, (held) =>
          Effect.sync(() => {
            const known = Option.flatMap(Result.getSuccess(held), settled);
            if (Option.isSome(known)) return [Result.succeed(known.value), Option.none()] as const;
            return [Result.try(() => db.transaction(work).immediate()), Option.some(Result.try({ try: read, catch: reasonOf }))] as const;
          }),
        ),
      );
    const full = (integration: string, limit: AccountLimit) => limit === "one" && (connectedOn.get(integration, states.Active, states.Paused)?.held ?? 0) > 0;
    const publishing = (work: () => Publication) => Effect.map(changing(work), Result.getOrElse(() => unclear));
    const registry: AccountRegistry = {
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
          if (held._tag === "Deleting" || held._tag === "Erased") return voided("erased");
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
          }, unmovedBy(account, event)),
          (answer) => Effect.mapError(Effect.fromResult(answer), () => refused),
        ),
    };
    return registry;
  });

const enrolledIn = (rows: ReadonlyArray<Registered>, identities: ReadonlyArray<AccountIdentity>) =>
  rows.flatMap(({ account, integration, held }): ReadonlyArray<Enrolled> => {
    if (held?._tag !== "Active" && held?._tag !== "Paused") return [];
    const identity = identities.find((known) => known.account === account);
    return [{ account, integration, connection: held.connection, paused: held._tag === "Paused", bindings: identity?.bindings ?? [], folder: identity?.folder }];
  });

const knownIn = ({ account, integration, number, placement, held }: Registered, identities: ReadonlyArray<AccountIdentity>): Recorded => {
  const label = identities.find((known) => known.account === account)?.label ?? "";
  return { account, integration, number, placement, state: stateOf(held), ...(label === "" ? {} : { label }) };
};

export const layerRegistered = Layer.effect(AccountSource)(
  Effect.gen(function* () {
    const { known, changes } = yield* AccountRegistry;
    const fence = yield* FenceStore;
    const identities = Effect.orElseSucceed(fence.use((held) => held.identities), () => []);
    const enrolled = (rows: ReadonlyArray<Registered>) => Effect.map(identities, (held) => enrolledIn(rows, held));
    return AccountSource.of({
      device: "",
      known: Effect.flatMap(known, (rows) => Effect.map(identities, (named) => rows.map((row) => knownIn(row, named)))),
      current: Effect.flatMap(Effect.orElseSucceed(known, () => []), enrolled),
      changes: Stream.changes(Stream.mapEffect(changes, enrolled)),
    });
  }),
);

export const layerAccountRegistry = (installation: string) =>
  Layer.effect(AccountRegistry)(
    Effect.acquireRelease(Effect.try({ try: () => openAt(installation), catch: reasonOf }), (db) => Effect.sync(() => db.close())).pipe(
      Effect.flatMap(registryOver),
      Effect.catch((reason) => Effect.as(Effect.logWarning(`The accounts in ${registryFile(installation)} cannot be read, so no account is active: ${reason}.`), unreadRegistry)),
    ),
  );
