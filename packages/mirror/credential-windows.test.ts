import { ptr } from "bun:ffi";
import { afterAll, describe, expect, test } from "bun:test";
import path from "node:path";
import { Cause, Effect, Exit, Layer, Redacted } from "effect";
import { Reactivity } from "effect/reactivity";
import { layerAt } from "./carrier.ts";
import { type CredentialRef, credentialId, Credentials, keyFor, missing, removal, unavailable } from "./credential.ts";
import { errors, layerWindows, removed, stored, type Win32, win32 } from "./credential-windows.ts";
import { protectedOpen } from "./gate.ts";
import { bodies, carrier, hashes, keyOf, optionsOf, scratch, withStore, write } from "./test/support.ts";

const run = crypto.randomUUID().slice(0, 8);
const refOf = (account: string, generation = "g1"): CredentialRef => ({ purpose: "mirror", account: `${account}-${run}`, generation });
const created: CredentialRef[] = [];

afterAll(() => {
  for (const ref of created) removed(win32(), credentialId(ref));
});

const ask = <A>(layer: Layer.Layer<Credentials>, use: Effect.Effect<A, never, Credentials>) => Effect.runPromise(use.pipe(Effect.provide(layer)));

const lookupOf = (ref: CredentialRef) => Effect.flatMap(Credentials, (credentials) => credentials.lookup(ref));

const refusedRetained = async (directory: string, ref: CredentialRef, layer: Layer.Layer<Credentials>) => {
  const file = path.join(directory, "a.db");
  await withStore(optionsOf(file, { generation: "fresh", key: keyOf(1), journal: "wal" }), write("kept"));
  const before = await hashes(directory);
  const { key: _, ...options } = optionsOf(file);
  const exit = await Effect.runPromise(
    protectedOpen(options, keyFor(ref, "retained"), "win32", layerAt(carrier.path)).pipe(
      Effect.flatMap(() => Effect.void),
      Effect.exit,
      Effect.scoped,
      Effect.provide(Layer.merge(Reactivity.layer, layer)),
    ),
  );
  return { failure: Exit.isFailure(exit) ? Cause.squash(exit.cause) : undefined, same: JSON.stringify(await hashes(directory)) === JSON.stringify(before) };
};

const removeOf = (ref: CredentialRef) => Effect.flatMap(Credentials, (credentials) => credentials.remove(ref));

const memory = (entries: ReadonlyArray<readonly [string, Uint8Array]>, deleteError?: number) => {
  const table = new Map(entries.map(([target, key]) => [target, Buffer.from(key)]));
  const kept: Buffer[] = [];
  let last = 0;
  const targetOf = (name: Buffer) => name.toString("utf16le").replace(/\0+$/u, "");
  const api: Win32 = {
    CredReadW: (target, _type, _flags, out) => {
      const blob = table.get(targetOf(target));
      if (blob === undefined) {
        last = errors.notFound;
        return 0;
      }
      const credential = Buffer.alloc(80);
      credential.writeUInt32LE(blob.length, 32);
      credential.writeBigUInt64LE(BigInt(ptr(blob)), 40);
      credential.writeUInt32LE(2, 48);
      kept.push(credential);
      out[0] = BigInt(ptr(credential));
      return 1;
    },
    CredWriteW: () => 0,
    CredDeleteW: (target) => {
      if (deleteError === undefined && table.delete(targetOf(target))) return 1;
      last = deleteError ?? errors.notFound;
      return 0;
    },
    CredFree: () => undefined,
    GetLastError: () => last,
    CreateMutexW: () => 1n,
    WaitForSingleObject: () => 0,
    ReleaseMutex: () => 1,
    CloseHandle: () => 1,
  };
  return { api, table };
};

describe("a WinCred removal", () => {
  test("deletes the credential, so the next lookup and a second removal read missing, and a denied deletion keeps the key and reads Denied", async () => {
    const ref = refOf("removed");
    const kept = memory([[credentialId(ref), keyOf(21)]]);
    const layer = layerWindows({ api: () => kept.api });
    const [first, after, second] = await ask(layer, Effect.all([removeOf(ref), lookupOf(ref), removeOf(ref)]));
    const denied = memory([[credentialId(ref), keyOf(22)]], errors.accessDenied);
    const refused = await ask(layerWindows({ api: () => denied.api }), removeOf(ref));
    expect({ first, after, second, left: kept.table.size, refused, stays: denied.table.size }).toEqual({ first: removal, after: missing, second: missing, left: 0, refused: unavailable("Denied"), stays: 1 });
  });
});

const failing = (code: number): Win32 => ({ ...win32(), CredReadW: () => 0, GetLastError: () => code });

const losing = (reads: number): Win32 => {
  const real = win32();
  let left = reads;
  let lost = false;
  return {
    ...real,
    CredReadW: (...args) => {
      lost = left-- > 0;
      return lost ? 0 : real.CredReadW(...args);
    },
    GetLastError: () => (lost ? 0 : real.GetLastError()),
  };
};

describe.skipIf(process.platform !== "win32")("the WinCred credential service", () => {
  test("a confirmed missing credential reads key-missing and leaves the database files byte for byte", async () => {
    await scratch(async (directory) => {
      const ref = refOf("missing");
      expect(await ask(layerWindows(), lookupOf(ref))).toEqual(missing);
      expect(await refusedRetained(directory, ref, layerWindows())).toMatchObject({ failure: { _tag: "StoreRefused", reason: "KeyMissing" }, same: true });
    });
  });

  test("a denial and an absent logon set read locked with their cause and leave the database files byte for byte", async () => {
    const outcomes = [];
    for (const code of [errors.accessDenied, errors.noSuchLogonSession]) {
      const layer = layerWindows({ api: () => failing(code) });
      outcomes.push([await ask(layer, lookupOf(refOf("seam"))), await scratch((directory) => refusedRetained(directory, refOf("seam"), layer))]);
    }
    expect(outcomes).toMatchObject([
      [unavailable("Denied"), { failure: { _tag: "StoreLocked", cause: "Denied" }, same: true }],
      [unavailable("LogonSetAbsent"), { failure: { _tag: "StoreLocked", cause: "LogonSetAbsent" }, same: true }],
    ]);
  });

  test("a read whose error code is lost reads again, and a code lost on every read reads ErrorLost", async () => {
    const ref = refOf("lost");
    created.push(ref);
    const once = losing(1);
    const always = losing(Number.POSITIVE_INFINITY);
    const made = await ask(layerWindows({ api: () => once }), Effect.flatMap(Credentials, (credentials) => credentials.create(ref, keyOf(14))));
    const read = await ask(layerWindows({ api: () => always }), lookupOf(ref));
    expect([made._tag === "Found" ? Buffer.from(Redacted.value(made.key)).equals(keyOf(14)) : made, read]).toEqual([true, unavailable("ErrorLost")]);
  });

  test("accounts that differ in case alone keep distinct credentials, and each persists with CRED_PERSIST_LOCAL_MACHINE", async () => {
    const upper = refOf("Case");
    const lower = refOf("case");
    created.push(upper, lower);
    const [first, second] = await ask(layerWindows(), Effect.flatMap(Credentials, (credentials) => Effect.all([credentials.create(upper, keyOf(11)), credentials.create(lower, keyOf(12))])));
    expect([first, second].map((lookup) => (lookup._tag === "Found" ? Redacted.value(lookup.key) : lookup))).toEqual([keyOf(11), keyOf(12)]);
    expect([stored(win32(), credentialId(upper)), stored(win32(), credentialId(lower))].map(({ persist }) => persist)).toEqual([2, 2]);
  });

  test("an account of 16360 characters, whose id is too long for a kernel object name, creates its credential and reads it back", async () => {
    const ref = refOf("a".repeat(16351));
    created.push(ref);
    const [made, read] = await ask(layerWindows(), Effect.flatMap(Credentials, (credentials) => Effect.all([credentials.create(ref, keyOf(13)), credentials.lookup(ref)])));
    expect([made, read].map((lookup) => (lookup._tag === "Found" ? Redacted.value(lookup.key) : lookup))).toEqual([keyOf(13), keyOf(13)]);
  });

  test("a created credential is removed from WinCred, and the next lookup reads missing", async () => {
    const ref = refOf("remove");
    created.push(ref);
    const [made, gone, after] = await ask(layerWindows(), Effect.flatMap(Credentials, (credentials) => Effect.all([credentials.create(ref, keyOf(23)), credentials.remove(ref), credentials.lookup(ref)])));
    expect({ made: made._tag, gone, after }).toEqual({ made: "Found", gone: removal, after: missing });
  });

  test("two creators at once get one winner, and the winner reopens its store", async () => {
    await scratch(async (directory) => {
      const ref = refOf("race", "race");
      created.push(ref);
      const children = ["first", "second"].map((role) => Bun.spawn([process.execPath, path.join(import.meta.dir, "test", "creator.ts"), ref.account, role, directory], { stdout: "pipe", stderr: "pipe" }));
      const outputs = await Promise.all(children.map(async (child) => JSON.parse(await child.stdout.text())));
      expect(outputs[0]).toMatchObject({ _tag: "Found" });
      expect(outputs[1]).toEqual(outputs[0]);
      const file = path.join(directory, "race.db");
      const winner = await ask(layerWindows(), lookupOf(ref));
      if (winner._tag !== "Found") throw new Error(`the winner is ${winner._tag}`);
      await withStore(optionsOf(file, { generation: "fresh", key: Redacted.value(winner.key) }), write("won"));
      expect(await withStore(optionsOf(file, { key: Redacted.value(winner.key) }), bodies)).toEqual(["won"]);
    });
  });
});
