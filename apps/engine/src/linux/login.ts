import os from "node:os";
import { CString, dlopen, FFIType, read } from "bun:ffi";

const { i8, i32, u64, ptr } = FFIType;

const openSystemd = () =>
  dlopen("libsystemd.so.0", {
    sd_bus_new: { args: [ptr], returns: i32 },
    sd_bus_set_address: { args: [u64, ptr], returns: i32 },
    sd_bus_set_bus_client: { args: [u64, i32], returns: i32 },
    sd_bus_start: { args: [u64], returns: i32 },
    sd_bus_get_unique_name: { args: [u64, ptr], returns: i32 },
    sd_bus_set_method_call_timeout: { args: [u64, u64], returns: i32 },
    sd_bus_message_new_method_call: { args: [u64, ptr, ptr, ptr, ptr, ptr], returns: i32 },
    sd_bus_message_append_basic: { args: [u64, i8, ptr], returns: i32 },
    sd_bus_call: { args: [u64, u64, u64, ptr, ptr], returns: i32 },
    sd_bus_message_read_basic: { args: [u64, i8, ptr], returns: i32 },
    sd_bus_get_property_string: { args: [u64, ptr, ptr, ptr, ptr, ptr, ptr], returns: i32 },
    sd_bus_error_free: { args: [ptr], returns: FFIType.void },
    sd_bus_message_unref: { args: [u64], returns: u64 },
    sd_bus_flush_close_unref: { args: [u64], returns: u64 },
  }).symbols;

const openLibc = () =>
  dlopen("libc.so.6", { free: { args: [u64], returns: FFIType.void }, statfs: { args: [ptr, ptr], returns: i32 }, __errno_location: { args: [], returns: u64 } }).symbols;

let systemdOpened: ReturnType<typeof openSystemd> | undefined;
let libcOpened: ReturnType<typeof openLibc> | undefined;

const libc = () => (libcOpened ??= openLibc());

const text = (value: string) => Buffer.from(`${value}\0`);

const errnoName = (code: number) => Object.entries(os.constants.errno).find(([, value]) => value === code)?.[0] ?? `errno ${code}`;

export type Lookup = { readonly found: true; readonly path: string } | { readonly found: false; readonly reason: string };

const missing = (reason: string): Lookup => ({ found: false, reason });

const manager = { destination: text("org.freedesktop.login1"), path: text("/org/freedesktop/login1"), interface: text("org.freedesktop.login1.Manager"), member: text("GetUser") };

const user = { interface: text("org.freedesktop.login1.User"), member: text("RuntimePath") };

const lookupMillis = 8_000;

const first = (cell: BigUint64Array) => cell[0] ?? 0n;

const runtimePathOver = (systemd: ReturnType<typeof openSystemd>, bus: bigint, uid: number, limitToRest: () => number): Lookup => {
  const request = new BigUint64Array(1);
  const reply = new BigUint64Array(1);
  const error = new BigUint64Array(3);
  const failed = (step: string, result: number) => {
    const named = error[0] ? `${new CString(error[0])} (${error[1] ? new CString(error[1]) : "no message"})` : errnoName(-result);
    systemd.sd_bus_error_free(error);
    return missing(`${step} failed with ${named}`);
  };
  try {
    const created = systemd.sd_bus_message_new_method_call(bus, request, manager.destination, manager.path, manager.interface, manager.member);
    if (created < 0) return failed(`GetUser(${uid})`, created);
    const appended = systemd.sd_bus_message_append_basic(first(request), "u".charCodeAt(0), Uint32Array.of(uid));
    if (appended < 0) return failed(`GetUser(${uid})`, appended);
    const called = systemd.sd_bus_call(bus, first(request), 0n, error, reply);
    if (called < 0) return failed(`GetUser(${uid})`, called);
    const object = new BigUint64Array(1);
    const opened = systemd.sd_bus_message_read_basic(first(reply), "o".charCodeAt(0), object);
    if (opened < 0) return failed(`reading the reply of GetUser(${uid})`, opened);
    const limited = limitToRest();
    if (limited < 0) return failed(`limiting the lookup of user ${uid}`, limited);
    const runtime = new BigUint64Array(1);
    const got = systemd.sd_bus_get_property_string(bus, manager.destination, text(new CString(first(object))), user.interface, user.member, error, runtime);
    if (got < 0) return failed(`reading the RuntimePath of user ${uid}`, got);
    try {
      return { found: true, path: new CString(first(runtime)) };
    } finally {
      libc().free(first(runtime));
    }
  } finally {
    if (first(request)) systemd.sd_bus_message_unref(first(request));
    if (first(reply)) systemd.sd_bus_message_unref(first(reply));
  }
};

const systemBus = "unix:path=/run/dbus/system_bus_socket";

export const loginRuntimePath = (uid: number, address = systemBus): Lookup => {
  try {
    systemdOpened ??= openSystemd();
  } catch (error) {
    return missing(`the library of the login manager is unavailable (${error instanceof Error ? error.message : String(error)})`);
  }
  const systemd = systemdOpened;
  const cell = new BigUint64Array(1);
  const created = systemd.sd_bus_new(cell);
  if (created < 0) return missing(`the system bus is unavailable (${errnoName(-created)})`);
  const bus = first(cell);
  const end = performance.now() + lookupMillis;
  const limitToRest = () => systemd.sd_bus_set_method_call_timeout(bus, BigInt(Math.max(1, Math.ceil((end - performance.now()) * 1_000))));
  try {
    const steps = [() => systemd.sd_bus_set_address(bus, text(address)), () => systemd.sd_bus_set_bus_client(bus, 1), limitToRest, () => systemd.sd_bus_start(bus), () => systemd.sd_bus_get_unique_name(bus, new BigUint64Array(1)), limitToRest];
    for (const step of steps) {
      const result = step();
      if (result < 0) return missing(`the system bus at ${address} is unavailable (${errnoName(-result)})`);
    }
    return runtimePathOver(systemd, bus, uid, limitToRest);
  } finally {
    systemd.sd_bus_flush_close_unref(bus);
  }
};

const tmpfsMagic = 0x0102_1994n;

export const tmpfsRefusal = (directory: string) => {
  const status = new BigInt64Array(32);
  if (libc().statfs(text(directory), status) !== 0) return `cannot be examined (statfs failed with ${errnoName(read.i32(libc().__errno_location(), 0))})`;
  const type = status[0] ?? 0n;
  return type === tmpfsMagic ? undefined : `lies on a file system of type 0x${type.toString(16)}, not on a tmpfs`;
};
