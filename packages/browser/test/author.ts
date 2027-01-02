import { existsSync } from "node:fs";
import path from "node:path";
import type { AuthorFailure, ChangingAction } from "@ownmcp.dev/contracts/authoring";
import type { AuthorChain } from "@ownmcp.dev/core/dispatcher";
import { memoryCustodian } from "@ownmcp.dev/core/redact";
import { Effect, Result, type Scope } from "effect";
import { Reactivity } from "effect/reactivity";
import type { Authorities } from "../../core/grant.ts";
import { chainOf, type Intercept, withStore } from "../../core/test/author-chain.ts";
import { fencedBy, grantedFor, session } from "../../core/test/dispatch.ts";
import type { Journal } from "../../core/journal.ts";
import { type Captures, makeCaptures } from "../../mirror/capture.ts";
import { Carrier } from "../../mirror/carrier.ts";
import { type CredentialRef, credentialId, Credentials, found, missing, ready, removal, unavailable } from "../../mirror/credential.ts";
import { openFence } from "../../mirror/test/lifetime-support.ts";
import { carrier, fixedGrowth } from "../../mirror/test/support.ts";
import { straightTo } from "../authoring/path.ts";
import { makeRunner, type Opening, type OpenRecording, type Runner, type RunnerOptions, type Standing, type Tab } from "../authoring/runner.ts";
import { reconcile, type StoredCaptures } from "../authoring/reconciliation.ts";
import { makeMarks, makeTaught } from "../authoring/recorder.ts";

export const every: ReadonlySet<ChangingAction> = new Set(["navigate", "click", "hover", "scroll", "type", "press"]);

const toolOf = (action: string) => `page_${action}`;

const rights = grantedFor({ page_navigate: "write", page_click: "write", page_hover: "write", page_scroll: "write", page_type: "write", page_press: "write", message_send: "write" });

export const without = (tool: string): Authorities => ({ ...rights, tools: rights.tools.filter(({ name }) => name !== tool) });

export const owner = { _tag: "Account", account: "account-a" } as const;

export const makeKeys = () => {
  const keys = new Map<string, Uint8Array>();
  const state: { service: "open" | "ItemLocked" | "ServiceAbsent"; creates: number } = { service: "open", creates: 0 };
  const answered = <A, B>(work: () => A, otherwise: (reason: "ItemLocked" | "ServiceAbsent") => B) => Effect.sync(() => (state.service === "open" ? work() : otherwise(state.service)));
  const service = Credentials.of({
    lookup: (ref: CredentialRef) =>
      answered(() => {
        const key = keys.get(credentialId(ref));
        return key === undefined ? missing : found(key);
      }, unavailable),
    create: (ref: CredentialRef, key: Uint8Array) => {
      state.creates += 1;
      return answered(() => {
        keys.set(credentialId(ref), key);
        return found(key);
      }, unavailable);
    },
    remove: (ref: CredentialRef) => answered(() => (keys.delete(credentialId(ref)) ? removal : missing), unavailable),
    keyring: Effect.sync(() => (state.service === "open" ? ready : unavailable(state.service))),
  });
  return { keys, state, service };
};

export type Keys = ReturnType<typeof makeKeys>;

export const refusing = (code: number, message: string) => Object.assign(new Error(message), { code });

export const noRoom = () => Object.assign(refusing(13, "database or disk is full"), { osErrno: process.platform === "win32" ? 112 : 28 });

const failing = (faultOf: (text: string) => Error | undefined): Carrier["Service"] => {
  type Statement = Parameters<Carrier["Service"]["run"]>[0];
  const texts = new WeakMap<Statement, string>();
  const through = <A>(statement: Statement, work: () => A) => {
    const fault = faultOf((texts.get(statement) ?? "").trim());
    if (fault !== undefined) throw fault;
    return work();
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

export interface Desk {
  readonly root: string;
  readonly keys?: Keys;
  readonly available?: number;
  readonly ceiling?: number;
  readonly intercept?: Intercept;
  readonly captureFault?: (text: string) => Error | undefined;
}

export interface Post {
  readonly journal: Journal;
  readonly chain: AuthorChain;
  readonly captures: Captures;
  readonly stored: StoredCaptures;
  readonly reconciled: ReturnType<typeof reconcile>;
  readonly session: string;
  readonly live: { rights: Authorities; standing: Standing };
  readonly opens: () => number;
  readonly purposes: ReadonlyArray<Opening["purpose"]>;
  readonly thaws: Effect.Effect<void>;
  readonly runner: (options?: Partial<RunnerOptions>) => Effect.Effect<Runner, never, Scope.Scope>;
  readonly entries: (capture: string) => Effect.Effect<ReadonlyArray<{ readonly kind: string; readonly detail: unknown }>, unknown>;
}

export const secret = ["Zx81kQ7mP2", "vL9rTb4WnE"].join("");

export const seated = <A, E, R>(tab: Tab, { root, keys = makeKeys(), available = 2 ** 40, ceiling, intercept, captureFault }: Desk, use: (post: Post) => Effect.Effect<A, E, R>, chainOfSession?: string) => {
  const fresh = existsSync(path.join(root, "journal.db")) ? "retained" : "fresh";
  return withStore(
    path.join(root, "journal.db"),
    (journal, sql) =>
      Effect.gen(function* () {
        if (fresh === "retained") yield* journal.recover;
        const fence = yield* openFence(root, fresh);
        const growth = yield* fixedGrowth([root], available);
        const captures = yield* makeCaptures({ directory: path.join(root, "capture"), fence, growth, ...(ceiling === undefined ? {} : { ceiling }) });
        yield* captures.recover;
        const live: Post["live"] = { rights, standing: "signedIn" };
        const chain = yield* chainOf(journal, { ...session, authorities: fencedBy(Effect.sync(() => live.rights)) });
        const own = chainOfSession ?? (yield* chain.open("page_click"));
        const stored: StoredCaptures = { isOpen: captures.isOpen, settled: ({ account }, id, ending) => captures.settled({ _tag: "Account", account }, id, ending) };
        const purposes: Array<Opening["purpose"]> = [];
        const base: RunnerOptions = {
          chain,
          session: own,
          tab,
          pathFor: straightTo,
          offered: every,
          toolOf,
          invalidates: () => [],
          allows: (action) => Effect.sync(() => action === "snapshot" || action === "wait" || live.rights.tools.some(({ name }) => name === toolOf(action))),
          standing: Effect.sync(() => live.standing),
          open: (opening) =>
            Effect.map(captures.open(owner, opening), (recording): OpenRecording => {
              purposes.push(opening.purpose);
              return recording;
            }),
          required: ["accounts"],
          custodians: Effect.sync(() => [memoryCustodian("accounts", [{ value: secret, identified: true }])]),
          marks: makeMarks("s"),
          taught: makeTaught(),
          masksEarlier: () => Effect.void,
          isSessionOpen: (id) => journal.isSessionOpen(session, id),
          cools: (cooldown) => journal.coolDown(session.account, tab.origin, cooldown),
        };
        return yield* Effect.scoped(use({
          journal,
          chain,
          captures,
          stored,
          reconciled: reconcile(journal, stored),
          session: own,
          live,
          opens: () => purposes.length,
          purposes,
          thaws: Effect.orDie(Effect.asVoid(sql`DELETE FROM cooldown`)),
          runner: (options = {}) => makeRunner({ ...base, ...options }),
          entries: (capture) => Effect.map(captures.read(owner, capture), (kept) => kept ?? []),
        }));
      }).pipe(Effect.provideService(Credentials, keys.service), Effect.provideService(Carrier, captureFault === undefined ? carrier : failing(captureFault)), Effect.provide(Reactivity.layer)),
    { generation: fresh, ...(intercept === undefined ? {} : { intercept }) },
  );
};

const refusalIn = ({ _tag: _, cause, ...rest }: AuthorFailure) => ({ refused: cause, ...rest });

export const told = <A, R>(ran: Effect.Effect<A, AuthorFailure, R>) =>
  Effect.map(Effect.result(ran), (result) => (Result.isSuccess(result) ? result.success : refusalIn(result.failure)));
