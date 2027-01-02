import { Effect } from "effect";
import { Digest } from "effect/crypto";
import { Reactivity } from "effect/reactivity";
import type { SqlClient } from "effect/sql";
import { Carrier } from "../../mirror/carrier.ts";
import { open } from "../../mirror/store.ts";
import { type AuthorAction, type AuthorChain, makeAuthorChain, type Session, type Settlement } from "../dispatcher.ts";
import { type Admitted, type Journal, journalMigrations, type JournalOptions, makeJournal } from "../journal.ts";
import { fencedBy, fixture, grantedFor, session } from "./dispatch.ts";
import { carrier, journalKey, sealed } from "./journal-store.ts";

export const authorRights = grantedFor({ page_click: "write", page_type: "write", page_look: "read" });

export const author: Session = { ...session, authorities: fencedBy(Effect.succeed(authorRights)) };

export const chainOf = (journal: Journal, bound: Session = author) => Effect.provide(makeAuthorChain(journal, bound), Digest.layerWebCrypto);

export const click = (chain: string, after: string, selector = "#save"): AuthorAction => ({ session: chain, after, tool: "page_click", command: { action: "click", selector } });

export interface Turn {
  readonly origin?: string;
  readonly invalidates?: ReadonlyArray<string>;
  readonly beforeMarker?: Effect.Effect<void>;
}

export const makeRunner = (answer: (sent: number, notAfter: number) => Effect.Effect<Settlement, never, Admitted> = (sent) => Effect.succeed({ outcome: "committed", value: { sent } })) => {
  let sends = 0;
  let captures = 0;
  let hasSpace = true;
  const send = (notAfter: number) =>
    Effect.suspend(() => {
      sends += 1;
      return answer(sends, notAfter);
    });
  const act = (chain: AuthorChain, action: AuthorAction, { origin = fixture, invalidates = [], beforeMarker = Effect.void }: Turn = {}) =>
    Effect.gen(function* () {
      const position = yield* chain.lookup(action);
      if (position._tag !== "Free") return position;
      if (!hasSpace) return { _tag: "CaptureUnavailable" } as const;
      captures += 1;
      const capture = `capture-${captures}`;
      yield* beforeMarker;
      return yield* chain.dispatch(action, { origin, capture, invalidates, send });
    });
  return {
    act,
    sends: () => sends,
    captures: () => captures,
    fillCaptures: () => {
      hasSpace = false;
    },
  };
};

export type Fault = { readonly when: "before" | "after"; readonly error: Error };

export type Intercept = (text: string) => Fault | undefined;

export interface Opening {
  readonly generation?: "fresh" | "retained";
  readonly options?: Partial<JournalOptions>;
  readonly intercept?: Intercept;
}

const intercepted = (intercept: Intercept): Carrier["Service"] => {
  type Statement = Parameters<Carrier["Service"]["run"]>[0];
  const texts = new Map<Statement, string>();
  const through = <A>(statement: Statement, run: () => A): A => {
    const fault = intercept(texts.get(statement) ?? "");
    if (fault?.when === "before") throw fault.error;
    const value = run();
    if (fault !== undefined) throw fault.error;
    return value;
  };
  return {
    ...carrier,
    prepare: (connection, text) => {
      const statement = carrier.prepare(connection, text);
      texts.set(statement, text);
      return statement;
    },
    run: (statement, params) => through(statement, () => carrier.run(statement, params)),
    all: (statement, params) => through(statement, () => carrier.all(statement, params)),
    values: (statement, params) => through(statement, () => carrier.values(statement, params)),
  };
};

export const withStore = <A, E, R>(file: string, use: (journal: Journal, sql: SqlClient.SqlClient) => Effect.Effect<A, E, R>, { generation = "retained", options, intercept }: Opening = {}) =>
  Effect.scoped(
    Effect.gen(function* () {
      const sql = yield* open({ path: file, key: journalKey, identity: "dispatch", generation, migrations: journalMigrations });
      return yield* use(makeJournal(sql, { sealed, ...options }), sql);
    }),
  ).pipe(Effect.provideService(Carrier, intercept === undefined ? carrier : intercepted(intercept)), Effect.provide(Reactivity.layer));
