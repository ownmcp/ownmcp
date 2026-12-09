import { afterAll, describe, expect, test } from "bun:test";
import path from "node:path";
import { Cause, Effect, Exit, Layer, Redacted } from "effect";
import { Reactivity } from "effect/reactivity";
import { layerAt } from "./carrier.ts";
import { type CredentialRef, credentialId, Credentials, keyFor, missing, unavailable } from "./credential.ts";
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

describe.skipIf(process.platform !== "win32")("the WinCred credential service (row 1470)", () => {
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
