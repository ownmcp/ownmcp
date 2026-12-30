import { Cause, Context, Effect, Exit, Layer, Redacted } from "effect";
import { type LockCause, StoreLocked } from "./gate.ts";
import { keyBytes, StoreRefused } from "./store.ts";

export type Purpose = "mirror" | "journal" | "capture" | "issuer";

export interface CredentialRef {
  readonly purpose: Purpose;
  readonly account: string;
  readonly generation: string;
}

export type Lookup = { readonly _tag: "Found"; readonly key: Redacted.Redacted<Uint8Array> } | { readonly _tag: "Missing" } | { readonly _tag: "Unavailable"; readonly cause: LockCause };

export type Removal = { readonly _tag: "Removed" } | Exclude<Lookup, { readonly _tag: "Found" }>;

export const removal: Removal = { _tag: "Removed" };

export const found = (key: Uint8Array): Lookup => ({ _tag: "Found", key: Redacted.make(key) });
export const missing: Extract<Lookup, { readonly _tag: "Missing" }> = { _tag: "Missing" };
export const unavailable = (cause: LockCause): Extract<Lookup, { readonly _tag: "Unavailable" }> => ({ _tag: "Unavailable", cause });

export type Keyring = { readonly _tag: "Ready" } | { readonly _tag: "Unavailable"; readonly cause: LockCause };

export const ready: Keyring = { _tag: "Ready" };

export class Credentials extends Context.Service<
  Credentials,
  {
    readonly lookup: (ref: CredentialRef) => Effect.Effect<Lookup>;
    readonly create: (ref: CredentialRef, key: Uint8Array) => Effect.Effect<Lookup>;
    readonly remove: (ref: CredentialRef) => Effect.Effect<Removal>;
    readonly keyring: Effect.Effect<Keyring>;
  }
>()("ownmcp/mirror/Credentials") {}

const hex = (text: string) => Buffer.from(text, "utf8").toString("hex");

export const credentialAttributes = (ref: CredentialRef) => ({
  application: "dev.ownmcp.desktop.test",
  purpose: ref.purpose,
  account: hex(ref.account),
  generation: hex(ref.generation),
});

export const credentialId = (ref: CredentialRef) => {
  const { purpose, account, generation } = credentialAttributes(ref);
  return `ownmcp-test/${purpose}/${account}/${generation}`;
};

export const keyFor = (ref: CredentialRef, generation: "fresh" | "retained") =>
  Effect.gen(function* () {
    const credentials = yield* Credentials;
    const looked = yield* credentials.lookup(ref);
    const settled = looked._tag === "Missing" && generation === "fresh" ? yield* credentials.create(ref, crypto.getRandomValues(new Uint8Array(keyBytes))) : looked;
    switch (settled._tag) {
      case "Found": {
        const key = Redacted.value(settled.key);
        return key.length === keyBytes ? key : yield* new StoreLocked({ cause: "Malformed" });
      }
      case "Missing": {
        if (generation === "fresh") return yield* new StoreLocked({ cause: "Indeterminate" });
        const keyring = yield* credentials.keyring;
        if (keyring._tag !== "Ready") return yield* new StoreLocked({ cause: keyring.cause });
        return yield* new StoreRefused({ reason: "KeyMissing", detail: "the credential service holds no key for this store" });
      }
      case "Unavailable":
        return yield* new StoreLocked({ cause: settled.cause });
    }
  });

export const newKeyFor = (ref: CredentialRef) =>
  Effect.gen(function* () {
    const credentials = yield* Credentials;
    const key = crypto.getRandomValues(new Uint8Array(keyBytes));
    const stored = Effect.gen(function* () {
      const made = yield* credentials.create(ref, key);
      if (made._tag === "Unavailable") return yield* new StoreLocked({ cause: made.cause });
      if (made._tag === "Missing" || !Buffer.from(Redacted.value(made.key)).equals(key)) return yield* new StoreLocked({ cause: "Indeterminate" });
    });
    return yield* keyFor(ref, "retained").pipe(
      Effect.map((kept) => ({ key: kept, stored: Effect.void })),
      Effect.catchTag("StoreRefused", () => Effect.succeed({ key, stored })),
    );
  });

export const removedWith = (credentials: Credentials["Service"]) => (ref: CredentialRef) =>
  Effect.flatMap(credentials.remove(ref), (removed) => (removed._tag === "Unavailable" ? Effect.fail(new StoreLocked({ cause: removed.cause })) : Effect.succeed(removed._tag === "Removed")));

export type StoreState = "ready" | "locked" | "key_missing" | "unreadable" | "closed" | "unknown";

export const isMalformed = (error: unknown) => error instanceof StoreLocked && error.cause === "Malformed";

const unreadable: ReadonlySet<StoreRefused["reason"]> = new Set<StoreRefused["reason"]>(["KeyRejected", "Damaged"]);

export const isUnreadable = (error: unknown) => (error instanceof StoreRefused ? unreadable.has(error.reason) : isMalformed(error));

export type StoreOpening = Exclude<StoreState, "closed">;

export const storeStateOf = (exit: Exit.Exit<unknown, unknown>, current: boolean): StoreOpening => {
  if (!current) return "unknown";
  if (Exit.isSuccess(exit)) return "ready";
  const error = Cause.squash(exit.cause);
  if (isUnreadable(error)) return "unreadable";
  if (error instanceof StoreLocked) return "locked";
  if (error instanceof StoreRefused && error.reason === "KeyMissing") return "key_missing";
  return "unknown";
};

const absent = unavailable("ServiceAbsent");

const layerAbsent = Layer.succeed(Credentials)({ lookup: () => Effect.succeed(absent), create: () => Effect.succeed(absent), remove: () => Effect.succeed(absent), keyring: Effect.succeed(absent) });

export type Loaders = Readonly<Record<"darwin" | "linux" | "win32", () => Promise<Layer.Layer<Credentials>>>>;

const loaders: Loaders = {
  darwin: async () => (await import("./credential-darwin.ts")).layerDarwin(),
  linux: async () => (await import("./credential-linux.ts")).layerLinux(),
  win32: async () => (await import("./credential-windows.ts")).layerWindows(),
};

export const layerFor = (platform: string = process.platform, load: Loaders = loaders) =>
  platform === "darwin" || platform === "linux" || platform === "win32" ? Layer.unwrap(Effect.promise(load[platform])) : layerAbsent;
