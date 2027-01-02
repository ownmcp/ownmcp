import { existsSync, readdirSync } from "node:fs";
import path from "node:path";
import type { RedactedJson, RedactedText } from "@ownmcp.dev/core/redact";
import type { Connection, Statement } from "@ownmcp.dev/sqlcipher";
import { DateTime, Effect, Exit, Layer, Scope } from "effect";
import { Reactivity } from "effect/reactivity";
import { TestClock } from "effect/testing";
import { type CaptureOptions, type Captures, makeCaptures, type RecordedRequest } from "../capture.ts";
import { Carrier } from "../carrier.ts";
import { type CredentialRef, credentialId, Credentials, found, missing, ready, removal, unavailable } from "../credential.ts";
import type { CaptureOwner, Fence } from "../fence.ts";
import { openFence } from "./lifetime-support.ts";
import { carrier, fillingGrowth, fixedGrowth, fullVolume, onVolume, scratch } from "./support.ts";

export const mebibyte = 1024 * 1024;
export const day = 24 * 60 * 60 * 1000;

export const redacted = (text: string) => text as RedactedText;
export const json = (value: { readonly [key: string]: string | number }) => value as RedactedJson;

export const host = "shop.example:8443";
export const site: CaptureOwner = { _tag: "Site", site: host, profile: "desk" };
export const account: CaptureOwner = { _tag: "Account", account: "ann4selector" };

export const keychain = () => {
  const keys = new Map<string, Uint8Array>();
  const state = { locked: false };
  const unlocked = <A, B>(work: () => A, otherwise: B) => Effect.sync(() => (state.locked ? otherwise : work()));
  const locked = unavailable("ItemLocked");
  const service = Credentials.of({
    lookup: (ref: CredentialRef) =>
      unlocked(() => {
        const key = keys.get(credentialId(ref));
        return key === undefined ? missing : found(key);
      }, locked),
    create: (ref: CredentialRef, key: Uint8Array) =>
      unlocked(() => {
        keys.set(credentialId(ref), key);
        return found(key);
      }, locked),
    remove: (ref: CredentialRef) => unlocked(() => (keys.delete(credentialId(ref)) ? removal : missing), locked),
    keyring: Effect.sync(() => (state.locked ? locked : ready)),
  });
  return { keys, state, service };
};

const fillerOf = (root: string) => {
  const growth = fillingGrowth(Effect.runSync(fixedGrowth([root], 2 ** 40)), root);
  let held: Scope.Closeable | undefined;
  return {
    fill: () => {
      if (held !== undefined) return;
      held = Effect.runSync(Scope.make());
      Effect.runSync(Effect.provideService(growth.reserve({ operation: "test", purpose: "observation", peak: [] }), Scope.Scope, held));
    },
    empty: () => {
      if (held !== undefined) Effect.runSync(Scope.close(held, Exit.void));
      held = undefined;
    },
  };
};

const fullDisk = (filler?: ReturnType<typeof fillerOf>) => {
  const statements = new WeakMap<Statement, string>();
  const connections: Array<{ readonly file: string; readonly connection: Connection }> = [];
  const state: { refuses: (sql: string) => boolean } = { refuses: () => false };
  const checked = <A>(statement: Statement, work: () => A) => {
    const sql = statements.get(statement) ?? "";
    if (!/^(?:INSERT|UPDATE|DELETE|CREATE)/u.test(sql) || !state.refuses(sql)) return work();
    if (filler === undefined) throw Object.assign(new Error("database or disk is full"), { code: 13, osErrno: process.platform === "win32" ? 112 : 28 });
    filler.fill();
    return work();
  };
  const hasRoom = Effect.sync(() => {
    state.refuses = () => false;
    filler?.empty();
  });
  const service = Carrier.of({
    ...carrier,
    openExisting: (file, key) => {
      const connection = carrier.openExisting(file, key);
      connections.push({ file, connection });
      return connection;
    },
    prepare: (connection, sql) => {
      const statement = carrier.prepare(connection, sql);
      statements.set(statement, sql.trim());
      return statement;
    },
    run: (statement, params) => checked(statement, () => carrier.run(statement, params)),
    all: (statement, params) => checked(statement, () => carrier.all(statement, params)),
    values: (statement, params) => checked(statement, () => carrier.values(statement, params)),
  });
  return { state, connections, service, hasRoom };
};

interface Place {
  readonly root: string;
  readonly fence: Fence;
  readonly captures: Captures;
  readonly keys: ReturnType<typeof keychain>;
  readonly disk: ReturnType<typeof fullDisk>;
  readonly restarted: Effect.Effect<Captures, unknown, Provided>;
}

type Provided = Carrier | Credentials | Reactivity.Reactivity | Scope.Scope;

const madeAt =
  <A>(use: (place: Place) => Effect.Effect<A, unknown, Provided>, options: Partial<CaptureOptions> = {}, disk = fullDisk()) =>
  (root: string) => {
    const keys = keychain();
    return Effect.gen(function* () {
      const fence = yield* openFence(root, "fresh");
      const made = Effect.gen(function* () {
        return yield* makeCaptures({ directory: path.join(root, "capture"), fence, growth: yield* fixedGrowth([root], 1024 * mebibyte), ...options });
      });
      return yield* use({ root, fence, captures: yield* made, keys, disk, restarted: Effect.tap(made, ({ recover }) => recover) });
    }).pipe(
      Effect.scoped,
      Effect.provide(Layer.mergeAll(Layer.succeed(Carrier)(disk.service), Layer.succeed(Credentials)(keys.service), Reactivity.layer, TestClock.layer())),
      Effect.runPromise,
    );
  };

export const within = <A>(use: (place: Place) => Effect.Effect<A, unknown, Provided>, options: Partial<CaptureOptions> = {}) => scratch(madeAt(use, options));

export const onFullDisk = <A>(use: (place: Place) => Effect.Effect<A, unknown, Provided>) => (fullVolume === undefined ? within(use) : onVolume(fullVolume, (root) => madeAt(use, {}, fullDisk(fillerOf(root)))(root)));

export const absent = { state: "absent" } as const;

export const request = (overrides: Partial<RecordedRequest> = {}): RecordedRequest => ({
  reference: 1,
  at: 7,
  evidence: "unlinked",
  method: redacted("GET"),
  address: redacted("https://shop.example:8443/items"),
  status: 200,
  headers: json({ accept: "application/json" }),
  sent: absent,
  received: absent,
  ...overrides,
});

export const body = (bytes: number) => ({ state: "complete", text: redacted("x".repeat(bytes)) }) as const;

export const longest = { dispatch: "not-started", outcome: "OutcomeUnknown", cause: { _tag: "CoolingDown", until: DateTime.makeUnsafe(4_000_000_000_000), untilOrigin: "integration" } } as const;

export const filesIn = (root: string) => {
  const directory = path.join(root, "capture");
  return existsSync(directory) ? readdirSync(directory, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => path.join(entry.parentPath, entry.name)) : [];
};

export const mainFiles = (root: string) => filesIn(root).filter((file) => file.endsWith("captures.db"));

export const mainFile = (root: string) => mainFiles(root)[0] ?? "";

export const recorded = (captures: Captures, owner: CaptureOwner, ...requests: ReadonlyArray<RecordedRequest>) =>
  Effect.scoped(
    Effect.gen(function* () {
      const recording = yield* captures.open(owner);
      for (const one of requests) yield* recording.request(one);
      yield* recording.end;
      return recording.id;
    }),
  );

export const causeOf = (captures: Captures, owner: CaptureOwner) => Effect.scoped(Effect.match(captures.open(owner), { onSuccess: () => "opened" as const, onFailure: ({ cause }) => cause }));

export const idsOf = (captures: Captures, owner: CaptureOwner) => Effect.map(captures.list(owner), (rows) => rows.map(({ id }) => id));

export const heldCause = <A, E>(work: Effect.Effect<A, E>) => Effect.match(work, { onSuccess: () => "erased", onFailure: (error) => (typeof error === "object" && error !== null && "cause" in error ? String(error.cause) : String(error)) });
