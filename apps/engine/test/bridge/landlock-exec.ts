import { dlopen, FFIType as T, ptr } from "bun:ffi";
import { openSync, readdirSync } from "node:fs";

const [rulesText = "{}", ...command] = process.argv.slice(2);
const { read, write, ports } = JSON.parse(rulesText) as { readonly read: readonly string[]; readonly write: readonly string[]; readonly ports?: readonly number[] };
const libc = dlopen("libc.so.6", {
  syscall: { args: [T.i64, T.u64, T.u64, T.u64, T.u64, T.u64], returns: T.i64 },
  prctl: { args: [T.i32, T.u64, T.u64, T.u64, T.u64], returns: T.i32 },
  execve: { args: [T.ptr, T.ptr, T.ptr], returns: T.i32 },
}).symbols;
const must = (name: string, value: number | bigint) => {
  if (Number(value) < 0) throw new Error(`${name} failed`);
  return Number(value);
};
const abi = must("landlock version", libc.syscall(444n, 0n, 0n, 1n, 0n, 0n));
console.error(`LANDLOCK abi ${abi}, threads ${readdirSync("/proc/self/task").length}`);
const readRights = 0b1101n;
const allRights = abi >= 5 ? 0xffffn : abi >= 3 ? 0x7fffn : abi >= 2 ? 0x3fffn : 0x1fffn;
const attribute = BigUint64Array.of(allRights, abi >= 4 && ports !== undefined ? 0b10n : 0n, 0n);
const size = abi >= 6 ? 24n : abi >= 4 ? 16n : 8n;
const ruleset = must("landlock_create_ruleset", libc.syscall(444n, BigInt(ptr(attribute)), size, 0n, 0n, 0n));
const fileRights = 0b1_0000_0000_0111n | (abi >= 3 ? 1n << 14n : 0n) | (abi >= 5 ? 1n << 15n : 0n);
const add = (place: string, rights: bigint, isFile = false) => {
  const rule = new DataView(new ArrayBuffer(12));
  rule.setBigUint64(0, isFile ? rights & (fileRights & ~(1n << 12n)) : rights, true);
  rule.setInt32(8, openSync(place, 0o10000000), true);
  must(`landlock_add_rule ${place}`, libc.syscall(445n, BigInt(ruleset), 1n, BigInt(ptr(rule)), 0n, 0n));
};
const { statSync } = await import("node:fs");
for (const place of read) add(place, readRights, !statSync(place).isDirectory());
for (const place of write) add(place, allRights, !statSync(place).isDirectory());
for (const port of abi >= 4 ? (ports ?? []) : []) must("landlock port", libc.syscall(445n, BigInt(ruleset), 2n, BigInt(ptr(BigUint64Array.of(0b10n, BigInt(port)))), 0n, 0n));
must("no_new_privs", libc.prctl(38, 1n, 0n, 0n, 0n));
must("landlock_restrict_self", libc.syscall(446n, BigInt(ruleset), 0n, 0n, 0n, 0n));
const strings = command.map((text) => Buffer.from(`${text}\0`));
const pointers = BigUint64Array.from([...strings.map((text) => BigInt(ptr(text))), 0n]);
libc.execve(ptr(strings[0] ?? Buffer.alloc(1)), ptr(pointers), ptr(BigUint64Array.of(0n)));
throw new Error("execve failed");
