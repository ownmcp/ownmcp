import { Database } from "bun:sqlite";
import { randomInt } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { CatalogError } from "@ownmcp.dev/contracts/errors";
import { type Account, type AccountEvent, firstConnection, next, type Step } from "@ownmcp.dev/core/account";
import { said, traceOf } from "@ownmcp.dev/core/log";
import { mirrorClass } from "@ownmcp.dev/mirror/erase";
import type { AccountIdentity, Erasure } from "@ownmcp.dev/mirror/fence";
import { nodeHost } from "@ownmcp.dev/mirror/storage";
import { fullOf } from "@ownmcp.dev/mirror/storage-authority";
import { Effect, Layer, Option, Result, Stream, SubscriptionRef } from "effect";
import { browserClass, captureClass } from "./account-erasers.ts";
import { type Absent, type AccountLimit, AccountRegistry, AccountSource, type Enrolled, type Publication, type Recorded, type Registered, stateOf, type Unsaved } from "./accounts.ts";
import { mirrorLayout, registryFile } from "./mirror-layout.ts";
import { FenceStore } from "./platform.ts";
import { system } from "./system.ts";

const refused: CatalogError = { _tag: "StoreRefused" };

const missing: CatalogError = { _tag: "StoreMissing", store: "account_list" };

const unreadable: CatalogError = { _tag: "StoreRefused", reason: "unreadable" };

const newer: CatalogError = { _tag: "StoreRefused", reason: "newer_version" };

const notSaved: CatalogError = { _tag: "NotSaved" };

const unclear: Publication = { _tag: "Unclear" };

const absent: Absent = { _tag: "Absent" };

const voided = (reason: Extract<Publication, { readonly _tag: "Void" }>["reason"]): Publication => ({ _tag: "Void", reason });

export { registryFile };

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

const patience = 10_000;

const isEmpty = (installation: string) => (fs.lstatSync(registryFile(installation), { throwIfNoEntry: false })?.size ?? 0) === 0;

const isDamaged = (error: unknown) => error instanceof Error && "code" in error && /^SQLITE_(?:CORRUPT|NOTADB)/u.test(String(error.code));

const isNewer = (error: unknown) => error instanceof Error && "newer" in error && error.newer === true;

const lossOf = (installation: string, error: unknown) => {
  try {
    const stats = fs.lstatSync(registryFile(installation), { throwIfNoEntry: false });
    if (stats === undefined) return missing;
    return (stats.isFile() && stats.size === 0) || isDamaged(error) ? unreadable : isNewer(error) ? newer : refused;
  } catch {
    return refused;
  }
};

const openAt = (installation: string, wait: number, wasThere: boolean) => {
  const file = registryFile(installation);
  if (isEmpty(installation)) {
    if (wasThere || fs.lstatSync(mirrorLayout(installation).fence, { throwIfNoEntry: false }) !== undefined) throw said`it is missing or empty beside the stores of this device`;
    create(file);
  }
  const db = new Database(file, { readwrite: true, strict: true });
  try {
    db.exec(`PRAGMA busy_timeout = ${wait}`);
    const found = db.query<{ readonly user_version: number }, []>("PRAGMA user_version").get()?.user_version;
    if (found !== 1 && found !== version) throw Object.assign(said`it has version ${found ?? 0}, and this engine reads version ${version}`, { newer: (found ?? 0) > version });
    db.exec("PRAGMA journal_mode = WAL");
    db.exec("PRAGMA synchronous = FULL");
    if (found === 1) upgrade(db);
    db.exec(`PRAGMA busy_timeout = ${patience}`);
    return prepared(db);
  } catch (error) {
    db.close();
    throw error;
  }
};

const prepared = (db: Database) => {
  const all = db.query<Row, []>("SELECT * FROM account ORDER BY integration, number");
  const find = db.query<Row, [string]>("SELECT * FROM account WHERE selector = ?");
  const connectedOn = db.query<{ readonly held: number }, [string, string, string]>("SELECT count(*) AS held FROM account WHERE integration = ? AND state IN (?, ?)");
  const insert = db.query(
    "INSERT INTO account (selector, integration, number, connection, state, signed_out, checkpoint, unauthorized_at, placement) VALUES ($account, $integration, (SELECT coalesce(max(number), 0) + 1 FROM account WHERE integration = $integration), $connection, $state, $signedOut, $checkpoint, $unauthorizedAt, $placement)",
  );
  const update = db.query("UPDATE account SET connection = $connection, state = $state, signed_out = $signedOut, checkpoint = $checkpoint, unauthorized_at = $unauthorizedAt WHERE selector = $account");
  const read = (): ReadonlyArray<Registered> => all.all().map((row) => ({ account: row.selector, integration: row.integration, number: row.number, placement: row.placement, held: heldOf(row) }));
  return { db, find, connectedOn, insert, update, read };
};

const unmovedBy =
  (account: string, event: AccountEvent) =>
  (rows: ReadonlyArray<Registered>): Option.Option<Step> => {
    const held = rows.find((row) => row.account === account)?.held;
    const step = held === undefined || !("connection" in event) ? undefined : next(held, event);
    return Option.filter(Option.fromUndefinedOr(step), ({ _tag }) => _tag !== "Moved");
  };

type Table = ReturnType<typeof prepared>;

const listName = "the list of accounts";

const isBusy = (error: unknown) => error instanceof Error && "code" in error && typeof error.code === "string" && error.code.startsWith("SQLITE_BUSY");

const makeRegistry = (installation: string) =>
  Effect.gen(function* () {
    const refusalOf = (error: unknown): CatalogError => fullOf(listName, installation, error) ?? lossOf(installation, error);
    let table: Table | undefined;
    let wasThere = false;
    const close = () => {
      table?.db.close();
      table = undefined;
    };
    yield* Effect.addFinalizer(() => Effect.sync(close));
    const reading = (wait: number) =>
      Result.try({
        try: () => {
          wasThere ||= !isEmpty(installation);
          return (table ??= openAt(installation, wait, wasThere)).read();
        },
        catch: (error) => {
          close();
          return error;
        },
      });
    const first = reading(patience);
    if (Result.isFailure(first)) yield* Effect.logWarning(`The accounts in ${registryFile(installation)} cannot be read, so no account is active: ${traceOf(first.failure)}.`);
    const rows = yield* SubscriptionRef.make(Result.mapError(first, refusalOf));
    const readAgain = () => Result.mapError(reading(0), refusalOf);
    const reread = SubscriptionRef.modifyEffect(rows, (current) =>
      Effect.sync(() => {
        const next = Result.isSuccess(current) ? current : readAgain();
        return [next, next] as const;
      }),
    );
    const known = Effect.flatMap(
      Effect.flatMap(SubscriptionRef.get(rows), (held) => (Result.isSuccess(held) ? Effect.succeed(held) : reread)),
      Effect.fromResult,
    );
    const changed = <A>(work: (held: Table) => A): Result.Result<A, CatalogError> => {
      const held = table;
      if (held === undefined) return Result.fail(refused);
      return Result.try({ try: () => held.db.transaction(() => work(held)).immediate(), catch: (error) => (isBusy(error) ? notSaved : refusalOf(error)) });
    };
    const changing = <A>(work: (held: Table) => A, settled: (held: ReadonlyArray<Registered>) => Option.Option<A> = () => Option.none()) =>
      Effect.andThen(
        known,
        Effect.uninterruptible(
          SubscriptionRef.modifySomeEffect(rows, (held) =>
            Effect.sync(() => {
              const unmoved = Option.flatMap(Result.getSuccess(held), settled);
              if (Option.isSome(unmoved)) return [Result.succeed(unmoved.value), Option.none()] as const;
              return [changed(work), Option.some(readAgain())] as const;
            }),
          ),
        ),
      ).pipe(Effect.flatMap(Effect.fromResult));
    const full = ({ connectedOn }: Table, integration: string, limit: AccountLimit) => limit === "one" && (connectedOn.get(integration, states.Active, states.Paused)?.held ?? 0) > 0;
    const publishing = (work: (held: Table) => Publication) =>
      Effect.catch(changing(work), (error): Effect.Effect<Publication, Unsaved> => (error._tag === "StorageFull" || error._tag === "NotSaved" ? Effect.fail(error) : Effect.succeed(unclear)));
    const registry: AccountRegistry = {
      known,
      changes: Stream.map(SubscriptionRef.changes(rows), Result.getOrElse(() => [])),
      enrol: (account, integration, limit) =>
        publishing((open) => {
          if (open.find.get(account) !== null) return voided("exists");
          if (full(open, integration, limit)) return voided("limit");
          open.insert.run({ account, integration, placement: device, ...columnsOf(firstConnection) });
          return { _tag: "Done", account, connection: firstConnection.connection };
        }),
      connect: (account, connection, limit) =>
        publishing((open) => {
          const row = open.find.get(account);
          const held = row === null ? undefined : heldOf(row);
          if (row === null || held === undefined) return voided("absent");
          if (held._tag === "Deleting" || held._tag === "Erased") return voided("erased");
          const step = next(held, { _tag: "Connect", connection });
          if (step._tag !== "Moved") return voided("number");
          if (held._tag === "Disconnected" && full(open, row.integration, limit)) return voided("limit");
          open.update.run({ account, ...columnsOf(step.account) });
          return { _tag: "Done", account, connection: step.account.connection };
        }),
      apply: (account, event) =>
        changing(({ find, update }) => {
          const row = find.get(account);
          const held = row === null ? undefined : heldOf(row);
          if (held === undefined) return absent;
          const step = next(held, event);
          if (step._tag === "Moved") update.run({ account, ...columnsOf(step.account) });
          return step;
        }, unmovedBy(account, event)),
    };
    return registry;
  });

const enrolledIn = (rows: ReadonlyArray<Registered>, identities: ReadonlyArray<AccountIdentity>) =>
  rows.flatMap(({ account, integration, held }): ReadonlyArray<Enrolled> => {
    if (held?._tag !== "Active" && held?._tag !== "Paused") return [];
    const identity = identities.find((known) => known.account === account);
    return [{ account, integration, connection: held.connection, paused: held._tag === "Paused", bindings: identity?.bindings ?? [], folder: identity?.folder }];
  });

const takesAll = ({ selection }: Erasure) => [browserClass, mirrorClass, captureClass].every((name) => selection.includes(name));

const knownIn = ({ account, integration, number, placement, held }: Registered, identities: ReadonlyArray<AccountIdentity>, pending: ReadonlyArray<Erasure>): Recorded => {
  const label = identities.find((known) => known.account === account)?.label ?? "";
  const isDeleting = held?._tag === "Disconnected" && pending.some((erasure) => erasure.account === account && takesAll(erasure));
  return { account, integration, number, placement, state: isDeleting ? "deleting" : stateOf(held), ...(label === "" ? {} : { label }) };
};

export const layerRegistered = Layer.effect(AccountSource)(
  Effect.gen(function* () {
    const { known, changes } = yield* AccountRegistry;
    const fence = yield* FenceStore;
    const identities = Effect.orElseSucceed(fence.use((held) => held.identities), () => []);
    const pending = Effect.orElseSucceed(fence.use((held) => held.pending), () => []);
    const enrolled = (rows: ReadonlyArray<Registered>) => Effect.map(identities, (held) => enrolledIn(rows, held));
    return AccountSource.of({
      device: "",
      known: Effect.flatMap(known, (rows) => Effect.map(Effect.all([identities, pending]), ([named, open]) => rows.map((row) => knownIn(row, named, open)))),
      current: Effect.flatMap(Effect.orElseSucceed(known, () => []), enrolled),
      changes: Stream.changes(Stream.mapEffect(changes, enrolled)),
    });
  }),
);

export const layerAccountRegistry = (installation: string) => Layer.effect(AccountRegistry)(makeRegistry(installation));
