import { CString, dlopen, FFIType, type Pointer, read, toArrayBuffer } from "bun:ffi";
import { closeSync, constants, openSync, readlinkSync } from "node:fs";
import path from "node:path";
import type { Answer, Provider, Reply, Request } from "./credential-linux.ts";
import type { LockCause } from "./gate.ts";

declare const self: Worker;

type Address = Pointer | bigint;

const { ptr: P, i32, u32, u64, i64 } = FFIType;
const V = FFIType.void;

const glib = dlopen("libglib-2.0.so.0", {
  g_hash_table_new: { args: [P, P], returns: P },
  g_hash_table_insert: { args: [P, P, P], returns: i32 },
  g_hash_table_unref: { args: [P], returns: V },
  g_list_free: { args: [P], returns: V },
  g_error_free: { args: [P], returns: V },
  g_quark_to_string: { args: [u32], returns: P },
  g_variant_new_string: { args: [P], returns: P },
  g_variant_new_variant: { args: [P], returns: P },
  g_variant_new_dict_entry: { args: [P, P], returns: P },
  g_variant_new_array: { args: [P, P, u64], returns: P },
  g_variant_new_tuple: { args: [P, u64], returns: P },
  g_variant_new_boolean: { args: [i32], returns: P },
  g_variant_get_child_value: { args: [P, u64], returns: P },
  g_variant_get_string: { args: [P, P], returns: P },
  g_variant_get_uint32: { args: [P], returns: u32 },
  g_variant_unref: { args: [P], returns: V },
}).symbols;

const gio = dlopen("libgio-2.0.so.0", {
  g_dbus_proxy_get_connection: { args: [P], returns: P },
  g_dbus_proxy_call_sync: { args: [P, P, P, i32, i32, P, P], returns: P },
  g_dbus_connection_call_sync: { args: [P, P, P, P, P, P, P, i32, i32, P, P], returns: P },
  g_cancellable_is_cancelled: { args: [P], returns: i32 },
  g_object_unref: { args: [P], returns: V },
}).symbols;

const secret = dlopen("libsecret-1.so.0", {
  secret_service_get_type: { args: [], returns: u64 },
  secret_service_open_sync: { args: [u64, P, i32, P, P], returns: P },
  secret_service_search_sync: { args: [P, P, P, i32, P, P], returns: P },
  secret_service_get_session_algorithms: { args: [P], returns: P },
  secret_service_encode_dbus_secret: { args: [P, P], returns: P },
  secret_item_get_locked: { args: [P], returns: i32 },
  secret_item_load_secret_sync: { args: [P, P, P], returns: i32 },
  secret_item_get_secret: { args: [P], returns: P },
  secret_item_delete_sync: { args: [P, P, P], returns: i32 },
  secret_value_new: { args: [P, i64, P], returns: P },
  secret_value_get: { args: [P, P], returns: P },
  secret_value_unref: { args: [P], returns: V },
  secret_collection_for_alias_sync: { args: [P, P, i32, P, P], returns: P },
  secret_collection_get_locked: { args: [P], returns: i32 },
}).symbols;

const libc = dlopen("libc.so.6", { flock: { args: [i32, i32], returns: i32 } }).symbols;

const openSession = 1 << 1;
const searchAll = 1 << 1;
const lockExclusive = 2;
const lockNonBlocking = 4;
const busName = "org.freedesktop.secrets";
const creators = new Set(["gnome-keyring-daemon"]);

class Stopped extends Error {
  constructor(readonly lookup: Answer) {
    super(lookup._tag);
  }
}

const unavailable = (cause: LockCause): Answer => ({ _tag: "Unavailable", cause });
const text = (value: string) => Buffer.from(`${value}\0`, "utf8");
const string = (address: Address | null) => (address === null || address === 0n ? undefined : new CString(typeof address === "bigint" ? Number(address) : address).toString());

interface Failure {
  readonly domain: string | undefined;
  readonly code: number;
  readonly message: string | undefined;
}

const call = <A>(run: (error: BigUint64Array) => A) => {
  const slot = new BigUint64Array(1);
  const value = run(slot);
  const address = slot[0] ?? 0n;
  if (address === 0n) return { value, failure: undefined };
  const failure: Failure = { domain: string(glib.g_quark_to_string(read.u32(address, 0))), code: read.i32(address, 4), message: string(BigInt(read.ptr(address, 8))) };
  glib.g_error_free(address);
  return { value, failure };
};

const lookupOfFailure = (failure: Failure): Answer => {
  if (failure.domain === "g-io-error-quark" && (failure.code === 19 || failure.code === 24)) return unavailable("Indeterminate");
  if (failure.domain === "g-dbus-error-quark" && (failure.code === 2 || failure.code === 3)) return unavailable("ServiceAbsent");
  if (failure.domain === "secret-error" && failure.code === 2) return unavailable("ItemLocked");
  return unavailable("Indeterminate");
};

const checked = <A>(run: (error: BigUint64Array) => A) => {
  const { value, failure } = call(run);
  if (failure !== undefined) throw new Stopped(lookupOfFailure(failure));
  return value;
};

const variants = (values: readonly (Address | null)[]) => new BigUint64Array(values.map((value) => BigInt(value ?? 0)));

const tuple = (values: readonly (Address | null)[]) => glib.g_variant_new_tuple(variants(values), values.length);

const childString = (variant: Address, index: number) => {
  const child = glib.g_variant_get_child_value(variant, index);
  try {
    return child === null ? undefined : string(glib.g_variant_get_string(child, null));
  } finally {
    if (child !== null) glib.g_variant_unref(child);
  }
};

const busCall = (connection: Address, method: string, argument: string, cancellable: bigint) =>
  checked((error) =>
    gio.g_dbus_connection_call_sync(connection, text("org.freedesktop.DBus"), text("/org/freedesktop/DBus"), text("org.freedesktop.DBus"), text(method), tuple([glib.g_variant_new_string(text(argument))]), null, 0, -1, cancellable, error),
  );

const ownerOf = (connection: Address, cancellable: bigint) => {
  const reply = busCall(connection, "GetNameOwner", busName, cancellable);
  if (reply === null) throw new Stopped(unavailable("ServiceAbsent"));
  const owner = childString(reply, 0);
  glib.g_variant_unref(reply);
  return owner;
};

const backendOf = (connection: Address, cancellable: bigint) => {
  const reply = busCall(connection, "GetConnectionUnixProcessID", busName, cancellable);
  if (reply === null) return undefined;
  const child = glib.g_variant_get_child_value(reply, 0);
  const pid = child === null ? undefined : glib.g_variant_get_uint32(child);
  if (child !== null) glib.g_variant_unref(child);
  glib.g_variant_unref(reply);
  try {
    return pid === undefined ? undefined : path.basename(readlinkSync(`/proc/${pid}/exe`));
  } catch {
    return undefined;
  }
};

const listItems = (list: Address | null) => {
  const items: bigint[] = [];
  for (let node = list === null ? 0 : Number(list); node !== 0; node = read.ptr(node, 8)) {
    const item = read.ptr(node, 0);
    if (item !== 0) items.push(BigInt(item));
  }
  if (list !== null) glib.g_list_free(list);
  return items;
};

const search = (service: Address, attributes: Request["attributes"], cancellable: bigint) => {
  const kept = Object.entries(attributes).map(([name, value]) => [text(name), text(value)] as const);
  const table = glib.g_hash_table_new(null, null);
  if (table === null) throw new Stopped(unavailable("Indeterminate"));
  for (const [name, value] of kept) glib.g_hash_table_insert(table, name, value);
  try {
    return listItems(checked((error) => secret.secret_service_search_sync(service, null, table, searchAll, cancellable, error)));
  } finally {
    glib.g_hash_table_unref(table);
  }
};

const secretOf = (item: bigint, cancellable: bigint): Answer => {
  checked((error) => secret.secret_item_load_secret_sync(item, cancellable, error));
  const value = secret.secret_item_get_secret(item);
  if (value === null) return unavailable("ItemLocked");
  try {
    const length = new BigUint64Array(1);
    const bytes = secret.secret_value_get(value, length);
    const size = Number(length[0] ?? 0n);
    return { _tag: "Found", bytes: bytes === null || size === 0 ? new Uint8Array() : new Uint8Array(toArrayBuffer(bytes, 0, size)).slice() };
  } finally {
    secret.secret_value_unref(value);
  }
};

const fired = new Set<string>();

const pause = (request: Request, name: Request["pauses"][number], turn: number) => {
  if (!request.pauses.includes(name) || fired.has(name)) return;
  fired.add(name);
  postMessage({ paused: name, turn } satisfies Reply);
  const gate = new Int32Array(request.gate);
  for (let seen = Atomics.load(gate, 0); seen !== turn; seen = Atomics.load(gate, 0)) Atomics.wait(gate, 0, seen);
};

const lookupIn = (service: Address, request: Request, cancellable: bigint): Answer => {
  const items = search(service, request.attributes, cancellable);
  try {
    pause(request, "afterSearch", 1);
    const [item] = items;
    if (item === undefined) return { _tag: "Missing" };
    if (items.length > 1) return unavailable("Duplicate");
    if (secret.secret_item_get_locked(item) !== 0) return unavailable("ItemLocked");
    const loaded = secretOf(item, cancellable);
    return loaded._tag === "Found" && loaded.bytes.length !== 32 ? unavailable("Malformed") : loaded;
  } finally {
    for (const item of items) gio.g_object_unref(item);
  }
};

const locked = (file: string | undefined, cancellable: bigint) => {
  if (file === undefined) throw new Stopped(unavailable("Indeterminate"));
  const descriptor = openSync(file, constants.O_WRONLY | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
  const idle = new Int32Array(new SharedArrayBuffer(4));
  while (libc.flock(descriptor, lockExclusive | lockNonBlocking) !== 0) {
    if (gio.g_cancellable_is_cancelled(cancellable) !== 0) {
      closeSync(descriptor);
      throw new Stopped(unavailable("Indeterminate"));
    }
    Atomics.wait(idle, 0, 0, 20);
  }
  return descriptor;
};

const properties = (attributes: Request["attributes"]) => {
  const pairs = Object.entries(attributes).map(([name, value]) => glib.g_variant_new_dict_entry(glib.g_variant_new_string(text(name)), glib.g_variant_new_string(text(value))));
  const entries = [
    glib.g_variant_new_dict_entry(glib.g_variant_new_string(text("org.freedesktop.Secret.Item.Label")), glib.g_variant_new_variant(glib.g_variant_new_string(text("OwnMCP store key")))),
    glib.g_variant_new_dict_entry(glib.g_variant_new_string(text("org.freedesktop.Secret.Item.Attributes")), glib.g_variant_new_variant(glib.g_variant_new_array(null, variants(pairs), pairs.length))),
  ];
  return glib.g_variant_new_array(null, variants(entries), entries.length);
};

const dismiss = (collection: Address, prompt: string, cancellable: bigint) => {
  const connection = gio.g_dbus_proxy_get_connection(collection);
  if (connection === null) return;
  const { value } = call((error) => gio.g_dbus_connection_call_sync(connection, text(busName), text(prompt), text("org.freedesktop.Secret.Prompt"), text("Dismiss"), null, null, 0, -1, cancellable, error));
  if (value !== null) glib.g_variant_unref(value);
};

const keyringIn = (service: Address, cancellable: bigint): Answer => {
  const alias = checked((error) => secret.secret_collection_for_alias_sync(service, text("default"), 0, cancellable, error));
  if (alias === null) return unavailable("DefaultAbsent");
  try {
    return secret.secret_collection_get_locked(alias) !== 0 ? unavailable("DefaultLocked") : { _tag: "Ready" };
  } finally {
    gio.g_object_unref(alias);
  }
};

const createdIn = (service: Address, request: Request, key: Uint8Array, cancellable: bigint): Answer | undefined => {
  const alias = checked((error) => secret.secret_collection_for_alias_sync(service, text("default"), 0, cancellable, error));
  if (alias === null) return unavailable("DefaultAbsent");
  try {
    if (secret.secret_collection_get_locked(alias) !== 0) return unavailable("DefaultLocked");
    pause(request, "beforeCreate", 2);
    const value = secret.secret_value_new(Buffer.from(key), key.length, text("application/octet-stream"));
    if (value === null) return unavailable("Indeterminate");
    const encoded = secret.secret_service_encode_dbus_secret(service, value);
    secret.secret_value_unref(value);
    if (encoded === null) return unavailable("Indeterminate");
    const parameters = tuple([properties(request.attributes), encoded, glib.g_variant_new_boolean(0)]);
    const { value: reply, failure } = call((error) => gio.g_dbus_proxy_call_sync(alias, text("CreateItem"), parameters, 0, -1, cancellable, error));
    const refused = failure === undefined ? undefined : lookupOfFailure(failure);
    if (refused?._tag === "Unavailable" && refused.cause === "ItemLocked") return unavailable("DefaultLocked");
    if (refused?._tag === "Unavailable" && refused.cause !== "Indeterminate") return refused;
    if (reply === null || request.dropCreateReply) {
      if (reply !== null) glib.g_variant_unref(reply);
      return undefined;
    }
    const prompt = childString(reply, 1);
    glib.g_variant_unref(reply);
    if (prompt !== undefined && prompt !== "/") {
      dismiss(alias, prompt, cancellable);
      return unavailable("PromptRequired");
    }
    return undefined;
  } finally {
    gio.g_object_unref(alias);
  }
};

const createIn = (service: Address, connection: Address, request: Request, cancellable: bigint): Answer => {
  const descriptor = locked(request.lockFile, cancellable);
  try {
    const before = lookupIn(service, request, cancellable);
    if (before._tag !== "Missing") return before;
    if (!creators.has(backendOf(connection, cancellable) ?? "")) return unavailable("FirstKeyUnqualified");
    const refused = createdIn(service, request, request.key ?? new Uint8Array(), cancellable);
    if (refused !== undefined) return refused;
    const after = lookupIn(service, request, cancellable);
    return after._tag === "Missing" ? unavailable("Indeterminate") : after;
  } finally {
    closeSync(descriptor);
  }
};

const removeIn = (service: Address, request: Request, cancellable: bigint): Answer => {
  const descriptor = locked(request.lockFile, cancellable);
  try {
    const items = search(service, request.attributes, cancellable);
    try {
      if (items.length === 0) return { _tag: "Missing" };
      if (items.some((item) => secret.secret_item_get_locked(item) !== 0)) return unavailable("ItemLocked");
      for (const item of items) checked((error) => secret.secret_item_delete_sync(item, cancellable, error));
    } finally {
      for (const item of items) gio.g_object_unref(item);
    }
    const left = search(service, request.attributes, cancellable);
    for (const item of left) gio.g_object_unref(item);
    return left.length === 0 ? { _tag: "Removed" } : unavailable("Indeterminate");
  } finally {
    closeSync(descriptor);
  }
};

const answer = (request: Request): { readonly lookup: Answer; readonly provider: Provider } => {
  const cancellable = BigInt(request.cancellable);
  let provider: Provider = { owner: undefined, backend: undefined, algorithms: undefined };
  try {
    const service = checked((error) => secret.secret_service_open_sync(secret.secret_service_get_type(), null, request.op === "keyring" ? 0 : openSession, cancellable, error));
    if (service === null) return { lookup: unavailable("ServiceAbsent"), provider };
    try {
      const connection = gio.g_dbus_proxy_get_connection(service);
      if (connection === null) return { lookup: unavailable("ServiceAbsent"), provider };
      provider = { owner: ownerOf(connection, cancellable), backend: backendOf(connection, cancellable), algorithms: string(secret.secret_service_get_session_algorithms(service)) };
      const lookup = (() => {
        try {
          if (request.op === "keyring") return keyringIn(service, cancellable);
          return request.op === "lookup" ? lookupIn(service, request, cancellable) : request.op === "create" ? createIn(service, connection, request, cancellable) : removeIn(service, request, cancellable);
        } catch (error) {
          if (error instanceof Stopped) return error.lookup;
          throw error;
        }
      })();
      const settled = lookup._tag === "Missing" && !creators.has(provider.backend ?? "") ? unavailable("Indeterminate") : lookup;
      if (gio.g_cancellable_is_cancelled(cancellable) !== 0) return { lookup: settled, provider };
      const { value: owner } = call((error) => gio.g_dbus_connection_call_sync(connection, text("org.freedesktop.DBus"), text("/org/freedesktop/DBus"), text("org.freedesktop.DBus"), text("GetNameOwner"), tuple([glib.g_variant_new_string(text(busName))]), null, 0, -1, cancellable, error));
      const now = owner === null ? undefined : childString(owner, 0);
      if (owner !== null) glib.g_variant_unref(owner);
      return { lookup: now === provider.owner ? settled : unavailable("OwnerChanged"), provider };
    } finally {
      gio.g_object_unref(service);
    }
  } catch (error) {
    if (error instanceof Stopped) return { lookup: error.lookup, provider };
    return { lookup: unavailable("Indeterminate"), provider };
  }
};

self.onmessage = ({ data }: MessageEvent<Request>) => {
  postMessage(answer(data) satisfies Reply);
};
