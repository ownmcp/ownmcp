import { dlopen, FFIType, ptr } from "bun:ffi";
import { Effect, Layer, Option } from "effect";
import { type CredentialRef, credentialId, Credentials, found, type Keyring, type Lookup, missing, ready, removal, unavailable } from "./credential.ts";
import type { LockCause } from "./gate.ts";

export interface DarwinOptions {
  readonly tool?: string;
  readonly afterCheck?: Effect.Effect<void>;
}

const service = "dev.ownmcp.desktop.test";
const signature = "kych";
const longestLine = 4095;
const longestPath = 1024;
const limit = "5 seconds";
const exits = { done: 0, missing: 44, duplicate: 45 } as const;
const statuses = { done: 0, noSuchKeychain: -25294, noDefaultKeychain: -25307 } as const;
const unlocked = 1;
const domains = { user: 0, system: 1 } as const;

type Place = { readonly _tag: "Open"; readonly file: string } | Extract<Keyring, { readonly _tag: "Unavailable" }>;

const open = () => {
  const { i32, u32, u64, ptr: pointer } = FFIType;
  const security = dlopen("/System/Library/Frameworks/Security.framework/Security", {
    SecKeychainCopyDefault: { args: [pointer], returns: i32 },
    SecKeychainFindGenericPassword: { args: [pointer, u32, pointer, u32, pointer, pointer, pointer, pointer], returns: i32 },
    SecKeychainGetPath: { args: [u64, pointer, pointer], returns: i32 },
    SecKeychainGetStatus: { args: [u64, pointer], returns: i32 },
    SecKeychainItemCopyKeychain: { args: [u64, pointer], returns: i32 },
    SecKeychainGetPreferenceDomain: { args: [pointer], returns: i32 },
    SecKeychainSetPreferenceDomain: { args: [i32], returns: i32 },
  });
  const foundation = dlopen("/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation", { CFRelease: { args: [u64], returns: FFIType.void } });
  return { ...security.symbols, ...foundation.symbols };
};

let opened: ReturnType<typeof open> | undefined;

const system = () => (opened ??= open());

const stateOf = (keychain: bigint) => {
  const state = new Uint32Array(1);
  const status = system().SecKeychainGetStatus(keychain, ptr(state));
  return { status, locked: status === statuses.done && ((state[0] ?? 0) & unlocked) === 0 };
};

const fileOf = (keychain: bigint) => {
  const length = new Uint32Array([longestPath]);
  const name = Buffer.alloc(longestPath);
  return system().SecKeychainGetPath(keychain, ptr(length), ptr(name)) === statuses.done ? name.toString("utf8", 0, length[0]) : undefined;
};

const absent = new Set<number>([statuses.noDefaultKeychain, statuses.noSuchKeychain]);

const failed = (status: number) => unavailable(absent.has(status) ? "DefaultAbsent" : "Indeterminate");

const placeOf = (keychain: bigint, whenLocked: LockCause): Place => {
  const { status, locked } = stateOf(keychain);
  if (status !== statuses.done) return failed(status);
  if (locked) return unavailable(whenLocked);
  const file = fileOf(keychain);
  return file === undefined ? unavailable("Indeterminate") : { _tag: "Open", file };
};

const copied = (copy: (out: BigUint64Array) => number) => {
  const out = new BigUint64Array(1);
  const status = copy(out);
  return { status, copy: status === statuses.done ? out[0] : undefined };
};

const released = <A>(copy: bigint, use: (copy: bigint) => A) => {
  try {
    return use(copy);
  } finally {
    system().CFRelease(copy);
  }
};

const preferencesReread = () => {
  const { SecKeychainGetPreferenceDomain, SecKeychainSetPreferenceDomain } = system();
  const domain = new Int32Array(1);
  if (SecKeychainGetPreferenceDomain(ptr(domain)) !== statuses.done) return;
  const [current = domains.user] = domain;
  SecKeychainSetPreferenceDomain(current === domains.system ? domains.user : domains.system);
  SecKeychainSetPreferenceDomain(current);
};

const defaultPlace = (): Place => {
  preferencesReread();
  const { status, copy } = copied((out) => system().SecKeychainCopyDefault(ptr(out)));
  return copy === undefined ? failed(status) : released(copy, (keychain) => placeOf(keychain, "DefaultLocked"));
};

const itemPlace = (ref: CredentialRef) => {
  preferencesReread();
  const { SecKeychainFindGenericPassword, SecKeychainItemCopyKeychain } = system();
  const [name, account] = [Buffer.from(service), Buffer.from(credentialId(ref))];
  const item = copied((out) => SecKeychainFindGenericPassword(null, name.length, ptr(name), account.length, ptr(account), null, null, ptr(out))).copy;
  const keychain = item === undefined ? undefined : released(item, (found) => copied((out) => SecKeychainItemCopyKeychain(found, ptr(out))).copy);
  return keychain === undefined ? undefined : released(keychain, (held) => placeOf(held, "ItemLocked"));
};

const placeFor = (ref: CredentialRef) => () => itemPlace(ref) ?? defaultPlace();

const isWhole = (file: string) =>
  Effect.promise(() =>
    Bun.file(file)
      .slice(0, signature.length)
      .text()
      .then(
        (start) => start === signature,
        () => false,
      ),
  );

const quoted = (file: string) => `"${file.replaceAll(/["\\]/gu, "\\$&")}"`;

const keyIn = (text: string): Lookup => (/^[0-9a-f]{64}\n$/u.test(text) ? found(new Uint8Array(Buffer.from(text.trimEnd(), "hex"))) : unavailable("Malformed"));

export const layerDarwin = ({ tool = "/usr/bin/security", afterCheck = Effect.void }: DarwinOptions = {}) => {
  const ran = (words: ReadonlyArray<string>, line?: string) =>
    Effect.acquireUseRelease(
      Effect.try(() => Bun.spawn([tool, ...words], { stdin: line === undefined ? "ignore" : Buffer.from(line), stdout: "pipe", stderr: "ignore" })),
      (child) => Effect.promise(() => Promise.all([child.exited, child.stdout.text()])),
      (child) => Effect.sync(() => child.kill()),
    ).pipe(Effect.timeoutOption(limit), Effect.orElseSucceed(Option.none));

  const answered = <A extends { readonly _tag: string }>(place: () => Place, read: (code: number, text: string) => A | undefined, call: (file: string) => Effect.Effect<Option.Option<readonly [code: number, text: string]>>) =>
    Effect.gen(function* () {
      const before = place();
      if (before._tag === "Unavailable") return before;
      yield* afterCheck;
      const answer = Option.flatMapNullishOr(yield* call(before.file), ([code, text]) => read(code, text));
      if (Option.isSome(answer) && (answer.value._tag !== "Missing" || (yield* isWhole(before.file)))) return answer.value;
      const after = place();
      return after._tag === "Unavailable" ? after : unavailable("Indeterminate");
    });

  const itemOf = (ref: CredentialRef) => ["-s", service, "-a", credentialId(ref)];

  const lookup = (ref: CredentialRef) =>
    answered(placeFor(ref), (code, text) => (code === exits.done ? keyIn(text) : code === exits.missing ? missing : undefined), (file) => ran(["find-generic-password", ...itemOf(ref), "-w", file]));

  return Layer.succeed(Credentials)({
    lookup,
    create: (ref, key) =>
      Effect.gen(function* () {
        const added = yield* answered(defaultPlace, (code) => (code === exits.done || code === exits.duplicate ? ready : undefined), (file) => {
          const line = `add-generic-password ${itemOf(ref).join(" ")} -l "OwnMCP store key" -w ${Buffer.from(key).toString("hex")} ${quoted(file)}\n`;
          return Buffer.byteLength(line) > longestLine ? Effect.succeedNone : ran(["-i"], line);
        });
        if (added._tag === "Unavailable") return added;
        const settled = yield* lookup(ref);
        return settled._tag === "Missing" ? unavailable("Indeterminate") : settled;
      }),
    remove: (ref) => answered(placeFor(ref), (code) => (code === exits.done ? removal : code === exits.missing ? missing : undefined), (file) => ran(["delete-generic-password", ...itemOf(ref), file])),
    keyring: Effect.sync((): Keyring => {
      const place = defaultPlace();
      return place._tag === "Open" ? ready : place;
    }),
  });
};
