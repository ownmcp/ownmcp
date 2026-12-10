import { dlopen, FFIType, ptr, read, toArrayBuffer } from "bun:ffi";
import { createHash } from "node:crypto";
import { Duration, Effect, Layer } from "effect";
import { type CredentialRef, credentialId, Credentials, found, type Lookup, missing, ready, removal, unavailable } from "./credential.ts";

const { i32, u32, u64, ptr: pointer } = FFIType;

export interface Win32 {
  readonly CredReadW: (target: Buffer, type: number, flags: number, credential: BigUint64Array) => number;
  readonly CredWriteW: (credential: Buffer, flags: number) => number;
  readonly CredDeleteW: (target: Buffer, type: number, flags: number) => number;
  readonly CredFree: (credential: bigint) => void;
  readonly GetLastError: () => number;
  readonly CreateMutexW: (attributes: null, owned: number, name: Buffer) => bigint;
  readonly WaitForSingleObject: (handle: bigint, milliseconds: number) => number;
  readonly ReleaseMutex: (handle: bigint) => number;
  readonly CloseHandle: (handle: bigint) => number;
}

const open = (): Win32 => {
  const advapi32 = dlopen("advapi32.dll", {
    CredReadW: { args: [pointer, u32, u32, pointer], returns: i32 },
    CredWriteW: { args: [pointer, u32], returns: i32 },
    CredDeleteW: { args: [pointer, u32, u32], returns: i32 },
    CredFree: { args: [u64], returns: FFIType.void },
  });
  const kernel32 = dlopen("kernel32.dll", {
    GetLastError: { args: [], returns: u32 },
    CreateMutexW: { args: [pointer, i32, pointer], returns: u64 },
    WaitForSingleObject: { args: [u64, u32], returns: u32 },
    ReleaseMutex: { args: [u64], returns: i32 },
    CloseHandle: { args: [u64], returns: i32 },
  });
  return { ...advapi32.symbols, ...kernel32.symbols };
};

let opened: Win32 | undefined;

export const win32 = () => (opened ??= open());

const generic = 1;
const persistLocalMachine = 2;
const waitObject = 0;
const waitAbandoned = 0x80;

export const errors = { lost: 0, accessDenied: 5, notFound: 1168, noSuchLogonSession: 1312 } as const;

export const lookupOfError = (code: number): Exclude<Lookup, { readonly _tag: "Found" }> => {
  if (code === errors.notFound) return missing;
  if (code === errors.noSuchLogonSession) return unavailable("LogonSetAbsent");
  if (code === errors.accessDenied) return unavailable("Denied");
  if (code === errors.lost) return unavailable("ErrorLost");
  return unavailable("Indeterminate");
};

const wide = (text: string) => Buffer.from(`${text}\0`, "utf16le");

export interface Stored {
  readonly lookup: Lookup;
  readonly persist: number | undefined;
}

const readAttempts = 3;

export const stored = (api: Win32, target: string, attempts = readAttempts): Stored => {
  const out = new BigUint64Array(1);
  if (api.CredReadW(wide(target), generic, 0, out) === 0) {
    const code = api.GetLastError();
    if (code === errors.lost && attempts > 1) return stored(api, target, attempts - 1);
    return { lookup: lookupOfError(code), persist: undefined };
  }
  const credential = Number(out[0]);
  try {
    const size = read.u32(credential, 32);
    const blob = read.ptr(credential, 40);
    const key = size === 0 || blob === 0 ? new Uint8Array() : new Uint8Array(toArrayBuffer(blob, 0, size)).slice();
    return { lookup: found(key), persist: read.u32(credential, 48) };
  } finally {
    api.CredFree(out[0] ?? 0n);
  }
};

const written = (api: Win32, target: string, key: Uint8Array) => {
  const name = wide(target);
  const blob = Buffer.from(key);
  const credential = Buffer.alloc(80);
  credential.writeUInt32LE(generic, 4);
  credential.writeBigUInt64LE(BigInt(ptr(name)), 8);
  credential.writeUInt32LE(blob.length, 32);
  credential.writeBigUInt64LE(BigInt(ptr(blob)), 40);
  credential.writeUInt32LE(persistLocalMachine, 48);
  return api.CredWriteW(credential, 0) === 0 ? lookupOfError(api.GetLastError()) : undefined;
};

export const removed = (api: Win32, target: string) => api.CredDeleteW(wide(target), generic, 0) !== 0;

const mutex = (api: Win32, target: string, bound: Duration.Input) =>
  Effect.acquireRelease(
    Effect.gen(function* () {
      const handle = api.CreateMutexW(null, 0, wide(`Local\\ownmcp-credential-${createHash("sha256").update(target).digest("hex")}`));
      if (handle === 0n) return undefined;
      const deadline = Date.now() + Duration.toMillis(Duration.fromInputUnsafe(bound));
      while (Date.now() < deadline) {
        const state = api.WaitForSingleObject(handle, 0);
        if (state === waitObject || state === waitAbandoned) return handle;
        yield* Effect.sleep("20 millis");
      }
      api.CloseHandle(handle);
      return undefined;
    }),
    (handle) =>
      Effect.sync(() => {
        if (handle === undefined) return;
        api.ReleaseMutex(handle);
        api.CloseHandle(handle);
      }),
  );

export interface WindowsOptions {
  readonly api?: () => Win32;
  readonly bound?: Duration.Input;
  readonly afterRead?: Effect.Effect<void>;
  readonly afterReadBack?: Effect.Effect<void>;
}

export const layerWindows = (options: WindowsOptions = {}) => {
  const api = options.api ?? win32;
  const bound = options.bound ?? "5 seconds";
  return Layer.succeed(Credentials)({
    lookup: (ref: CredentialRef) => Effect.sync(() => stored(api(), credentialId(ref)).lookup),
    create: (ref: CredentialRef, key: Uint8Array) =>
      Effect.scoped(
        Effect.gen(function* () {
          const target = credentialId(ref);
          const held = yield* mutex(api(), target, bound);
          if (held === undefined) return unavailable("Indeterminate");
          const before = stored(api(), target).lookup;
          if (before._tag !== "Missing") return before;
          yield* options.afterRead ?? Effect.void;
          const failed = written(api(), target, key);
          if (failed !== undefined) return failed._tag === "Missing" ? unavailable("Indeterminate") : failed;
          const after = stored(api(), target).lookup;
          yield* options.afterReadBack ?? Effect.void;
          return after._tag === "Missing" ? unavailable("Indeterminate") : after;
        }),
      ),
    remove: (ref: CredentialRef) =>
      Effect.scoped(
        Effect.gen(function* () {
          const target = credentialId(ref);
          const held = yield* mutex(api(), target, bound);
          if (held === undefined) return unavailable("Indeterminate");
          const before = stored(api(), target).lookup;
          if (before._tag !== "Found") return before;
          if (!removed(api(), target)) {
            const refused = lookupOfError(api().GetLastError());
            if (refused._tag !== "Missing") return refused;
          }
          return stored(api(), target).lookup._tag === "Missing" ? removal : unavailable("Indeterminate");
        }),
      ),
    keyring: Effect.succeed(ready),
  });
};
