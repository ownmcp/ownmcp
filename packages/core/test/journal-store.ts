import { Carrier } from "../../mirror/carrier.ts";
import { carrier } from "../../mirror/test/support.ts";
import { type Migrations, open } from "../../mirror/store.ts";
import { Effect, Hash } from "effect";
import { Reactivity } from "effect/reactivity";
import type { SqlClient } from "effect/sql";
import { TestClock } from "effect/testing";
import { type Admission, type Budget, type Journal, journalMigrations, type JournalOptions, makeJournal } from "../journal.ts";

export { carrier };

export const journalKey = new Uint8Array(32).map((_, index) => (0xa5 + index * 13) & 0xff);

export const start = Date.UTC(2026, 11, 10, 9, 0, 0);
export const hour = 3_600_000;
export const day = 86_400_000;

const bucket = (span: number) => (at: number) => {
  const begin = Math.floor(at / span) * span;
  return { start: begin, end: begin + span };
};

export const budgetOf = (overrides: Partial<Budget> = {}): Budget => ({
  classLimit: 10,
  classWindow: bucket(hour),
  routeLimit: 10,
  dayLimit: 100,
  dayWindow: bucket(day),
  ...overrides,
});

export const writeOf = (overrides: Partial<Admission> = {}): Admission => ({
  account: "account-a",
  scope: "profile-1",
  tool: "message_send",
  operation: "message.send",
  effect: "write",
  origin: "https://fixture.test",
  class: "message",
  route: "send",
  weight: 1,
  requests: 1,
  identity: "identity-1",
  ...overrides,
});

export const readOf = (overrides: Partial<Admission> = {}): Admission => ({
  account: "account-a",
  scope: "profile-1",
  tool: "conversation_read",
  operation: "conversation.read",
  effect: "read",
  origin: "https://fixture.test",
  class: "read",
  route: "read",
  weight: 1,
  requests: 1,
  ...overrides,
});

export interface Session {
  readonly generation?: "fresh" | "retained";
  readonly migrations?: Migrations;
  readonly key?: Uint8Array;
  readonly options?: Partial<JournalOptions>;
  readonly carrier?: Carrier["Service"];
}

export const sealed = (content: string) => `seal:${Hash.string(content)}`;

export const withJournal = <A, E, R>(file: string, use: (journal: Journal) => Effect.Effect<A, E, R>, session: Session = {}) =>
  Effect.scoped(
    Effect.gen(function* () {
      const sql = yield* open({ path: file, key: session.key ?? journalKey, identity: "dispatch", generation: session.generation ?? "retained", migrations: session.migrations ?? journalMigrations });
      return yield* use(makeJournal(sql, { sealed, ...session.options }));
    }),
  ).pipe(Effect.provideService(Carrier, session.carrier ?? carrier), Effect.provide(Reactivity.layer));

export const migrationsBefore = (name: keyof typeof journalMigrations): Migrations => {
  const all = Object.entries(journalMigrations);
  return Object.fromEntries(all.slice(0, all.findIndex(([key]) => key === name)));
};

export const withSql = <A, E, R>(file: string, migrations: Migrations, use: (sql: SqlClient.SqlClient) => Effect.Effect<A, E, R>, generation: "fresh" | "retained" = "retained") =>
  Effect.scoped(Effect.flatMap(open({ path: file, key: journalKey, identity: "dispatch", generation, migrations }), use)).pipe(Effect.provideService(Carrier, carrier), Effect.provide(Reactivity.layer));

export const withOlderJournal = <A, E, R>(file: string, migrations: Migrations, use: (journal: Journal) => Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    yield* withSql(file, migrations, (sql) => Effect.all([sql`ALTER TABLE claim_role ADD COLUMN unit TEXT NOT NULL DEFAULT 'request'`, sql`ALTER TABLE history ADD COLUMN unit TEXT NOT NULL DEFAULT 'request'`, sql`ALTER TABLE claim ADD COLUMN executor TEXT`, sql`CREATE TABLE repeated_send (attempt TEXT, account TEXT, scope TEXT, claim TEXT, PRIMARY KEY (attempt, account, scope))`]), "fresh");
    const written = yield* withJournal(file, use, { migrations });
    yield* withSql(file, migrations, (sql) => Effect.all([sql`ALTER TABLE claim_role DROP COLUMN unit`, sql`ALTER TABLE history DROP COLUMN unit`, sql`ALTER TABLE claim DROP COLUMN executor`, sql`DROP TABLE repeated_send`]));
    return written;
  });

export const runAt = <A, E>(program: Effect.Effect<A, E>) => Effect.runPromise(Effect.andThen(TestClock.setTime(start), program).pipe(Effect.provide(TestClock.layer())));

export const advance = (millis: number) => TestClock.adjust(millis);
