import { describe, expect, test } from "bun:test";
import path from "node:path";
import { Cause, Effect, Exit, Formatter, Inspectable, Layer } from "effect";
import { Reactivity } from "effect/reactivity";
import { SqlClient } from "effect/sql";
import { Carrier } from "./carrier.ts";
import { type CredentialRef, credentialId, Credentials, found, keyFor, type Keyring, layerFor, type Lookup, missing, ready, removal, removedWith, storeStateOf, unavailable } from "./credential.ts";
import { protectedOpen, StoreLocked } from "./gate.ts";
import { StoreRefused } from "./store.ts";
import { bodies, carrier, hashes, keyOf, optionsOf, scratch, withStore, write } from "./test/support.ts";

const refOf = (account: string): CredentialRef => ({ purpose: "mirror", account, generation: "g1" });

const scripted = (entries: ReadonlyArray<readonly [CredentialRef, Lookup]>, rival?: Uint8Array, keyring: Keyring = ready) => {
  const table = new Map(entries.map(([ref, lookup]) => [credentialId(ref), lookup]));
  const counts = { lookups: 0, creates: 0 };
  const layer = Layer.succeed(Credentials)({
    lookup: (ref) => Effect.sync(() => ((counts.lookups += 1), table.get(credentialId(ref)) ?? missing)),
    create: (ref, key) =>
      Effect.sync(() => {
        counts.creates += 1;
        const winner = found(rival ?? key);
        table.set(credentialId(ref), winner);
        return winner;
      }),
    remove: (ref) => Effect.sync(() => (table.delete(credentialId(ref)) ? removal : missing)),
    keyring: Effect.succeed(keyring),
  });
  return { counts, layer, table };
};

const countingCarrier = () => {
  const opens = { create: 0, openExisting: 0 };
  const layer = Layer.succeed(Carrier)({
    ...carrier,
    create: (file: string, key: Uint8Array) => ((opens.create += 1), carrier.create(file, key)),
    openExisting: (file: string, key: Uint8Array) => ((opens.openExisting += 1), carrier.openExisting(file, key)),
  });
  return { opens, layer };
};

const opened = <A, E>(file: string, ref: CredentialRef, generation: "fresh" | "retained", credentials: Layer.Layer<Credentials>, use: Effect.Effect<A, E, SqlClient.SqlClient>) => {
  const counting = countingCarrier();
  const { key: _, ...options } = optionsOf(file, { generation });
  return Effect.runPromise(
    protectedOpen(options, keyFor(ref, generation), "linux", counting.layer).pipe(
      Effect.flatMap((client) => Effect.provideService(use, SqlClient.SqlClient, client)),
      Effect.exit,
      Effect.scoped,
      Effect.provide(Layer.merge(Reactivity.layer, credentials)),
      Effect.map((exit) => ({ exit, opens: counting.opens })),
    ),
  );
};

const failureOf = (exit: Exit.Exit<unknown, unknown>) => (Exit.isFailure(exit) ? Cause.squash(exit.cause) : undefined);

const seeded = async (directory: string, name: string, key: Uint8Array) => {
  const file = path.join(directory, name);
  await withStore(optionsOf(file, { generation: "fresh", key }), write(`${name} kept`));
  return file;
};

describe("the key effect of the protected open", () => {
  test("a retained store with a confirmed missing key reads key-missing, creates no key and opens nothing", async () => {
    await scratch(async (directory) => {
      const file = await seeded(directory, "a.db", keyOf(1));
      const before = await hashes(directory);
      const backend = scripted([]);
      const { exit, opens } = await opened(file, refOf("a"), "retained", backend.layer, bodies);
      expect(failureOf(exit)).toMatchObject({ _tag: "StoreRefused", reason: "KeyMissing" });
      expect({ creates: backend.counts.creates, opens }).toEqual({ creates: 0, opens: { create: 0, openExisting: 0 } });
      expect(await hashes(directory)).toEqual(before);
    });
  });

  test("a key that is not found counts as lost only while the key service is open", async () => {
    await scratch(async (directory) => {
      const file = await seeded(directory, "a.db", keyOf(1));
      const failures = [];
      for (const cause of ["DefaultLocked", "Indeterminate", "Denied", "ServiceAbsent"] as const) {
        const { exit } = await opened(file, refOf("a"), "retained", scripted([], undefined, unavailable(cause)).layer, bodies);
        failures.push(failureOf(exit));
      }
      expect(failures).toMatchObject(["DefaultLocked", "Indeterminate", "Denied", "ServiceAbsent"].map((cause) => ({ _tag: "StoreLocked", cause })));
    });
  });

  test("an unavailable service reads locked with its cause, creates no key and opens nothing, also for a fresh generation", async () => {
    await scratch(async (directory) => {
      const backend = scripted([[refOf("a"), unavailable("ServiceAbsent")]]);
      const retained = await opened(await seeded(directory, "a.db", keyOf(1)), refOf("a"), "retained", backend.layer, bodies);
      const fresh = await opened(path.join(directory, "new.db"), refOf("a"), "fresh", backend.layer, bodies);
      expect([failureOf(retained.exit), failureOf(fresh.exit)]).toMatchObject([
        { _tag: "StoreLocked", cause: "ServiceAbsent" },
        { _tag: "StoreLocked", cause: "ServiceAbsent" },
      ]);
      expect({ creates: backend.counts.creates, opens: [retained.opens, fresh.opens] }).toEqual({ creates: 0, opens: [{ create: 0, openExisting: 0 }, { create: 0, openExisting: 0 }] });
    });
  });

  test("a fresh generation opens with the winner that the service reads back, not with the key it offered", async () => {
    await scratch(async (directory) => {
      const file = path.join(directory, "a.db");
      const rival = keyOf(7);
      const backend = scripted([], rival);
      const { exit } = await opened(file, refOf("a"), "fresh", backend.layer, write("first"));
      expect({ success: Exit.isSuccess(exit), creates: backend.counts.creates }).toEqual({ success: true, creates: 1 });
      expect(await withStore(optionsOf(file, { key: rival }), bodies)).toEqual(["first"]);
    });
  });

  test("a fresh generation reuses a key that an interrupted initialization left, with no new key", async () => {
    await scratch(async (directory) => {
      const file = path.join(directory, "a.db");
      const backend = scripted([[refOf("a"), found(keyOf(3))]]);
      const { exit, opens } = await opened(file, refOf("a"), "fresh", backend.layer, write("resumed"));
      expect({ success: Exit.isSuccess(exit), creates: backend.counts.creates, opens }).toEqual({ success: true, creates: 0, opens: { create: 1, openExisting: 0 } });
      expect(await withStore(optionsOf(file, { key: keyOf(3) }), bodies)).toEqual(["resumed"]);
    });
  });

  test("a stored secret of 31 bytes reads locked Malformed before any open", async () => {
    await scratch(async (directory) => {
      const file = await seeded(directory, "a.db", keyOf(1));
      const { exit, opens } = await opened(file, refOf("a"), "retained", scripted([[refOf("a"), found(keyOf(1).slice(1))]]).layer, bodies);
      expect({ failure: failureOf(exit), opens }).toMatchObject({ failure: { _tag: "StoreLocked", cause: "Malformed" }, opens: { create: 0, openExisting: 0 } });
    });
  });

  test("no outcome and no rendering of a found lookup carries the key in hex, base64, raw, decimal or JSON form", async () => {
    await scratch(async (directory) => {
      const key = keyOf(5);
      const file = await seeded(directory, "a.db", keyOf(1));
      const exits = await Promise.all(
        [found(key), found(key.slice(1)), missing, unavailable("Denied")].map(async (lookup) => (await opened(file, refOf("a"), "retained", scripted([[refOf("a"), lookup]]).layer, bodies)).exit),
      );
      const lookups = [found(key), found(key.slice(1))].map((lookup) => `${JSON.stringify(lookup)} ${String(lookup)} ${String(lookup._tag === "Found" && lookup.key)} ${Cause.pretty(Cause.fail(lookup))} ${Inspectable.toStringUnknown(lookup)} ${Formatter.format(lookup)}`);
      const shown = [...exits.map((exit) => (Exit.isFailure(exit) ? `${JSON.stringify(Cause.squash(exit.cause))} ${String(Cause.squash(exit.cause))} ${Cause.pretty(exit.cause)}` : "")), ...lookups].join("\n");
      const forms = [key, key.slice(1)].flatMap((bytes) => [
        Buffer.from(bytes).toString("hex"),
        Buffer.from(bytes).toString("base64"),
        Buffer.from(bytes).toString("latin1"),
        Array.from(bytes).join(","),
        JSON.stringify(bytes).slice(1, -1),
      ]);
      expect(forms.filter((form) => shown.includes(form))).toEqual([]);
      expect(exits.map((exit) => failureOf(exit))).toMatchObject([{ _tag: "StoreRefused", reason: "KeyRejected" }, { _tag: "StoreLocked" }, { _tag: "StoreRefused" }, { _tag: "StoreLocked" }]);
    });
  });
});

describe("two accounts with separate keys", () => {
  test("a locked service, a missing entry and a wrong key for A give distinct states, open A only for the wrong key, leave A's files and let B read and write", async () => {
    await scratch(async (directory) => {
      const a = await seeded(directory, "a.db", keyOf(1));
      const b = await seeded(directory, "b.db", keyOf(2));
      const before = await hashes(directory);
      const outcomes = [];
      for (const [label, lookup] of [
        ["locked", unavailable("ItemLocked")],
        ["missing", missing],
        ["wrong key", found(keyOf(9))],
      ] as const) {
        const backend = scripted([
          [refOf("a"), lookup],
          [refOf("b"), found(keyOf(2))],
        ]);
        const forA = await opened(a, refOf("a"), "retained", backend.layer, bodies);
        const forB = await opened(b, refOf("b"), "retained", backend.layer, Effect.andThen(write(`b during ${label}`), bodies));
        outcomes.push({ label, a: failureOf(forA.exit), aOpens: forA.opens.openExisting, b: Exit.isSuccess(forB.exit) ? forB.exit.value.at(-1) : failureOf(forB.exit) });
      }
      expect(outcomes).toMatchObject([
        { label: "locked", a: { _tag: "StoreLocked", cause: "ItemLocked" }, aOpens: 0, b: "b during locked" },
        { label: "missing", a: { _tag: "StoreRefused", reason: "KeyMissing" }, aOpens: 0, b: "b during missing" },
        { label: "wrong key", a: { _tag: "StoreRefused", reason: "KeyRejected" }, aOpens: 2, b: "b during wrong key" },
      ]);
      const after = await hashes(directory);
      expect({ db: after["a.db"], wal: after["a.db-wal"] }).toEqual({ db: before["a.db"], wal: before["a.db-wal"] });
    });
  });
});

describe("the store state seam", () => {
  test("a failed service reads locked and a conclusive miss reads key_missing, each for its own store, a damaged store or a broken key reads unreadable, an error without a proof of damage does not, an opened store reads ready and a stale observation reads unknown", () => {
    const locked = Exit.fail(new StoreLocked({ cause: "ServiceAbsent" }));
    const keyMissing = Exit.fail(new StoreRefused({ reason: "KeyMissing", detail: "the credential service holds no key for this store" }));
    const unreadable = [new StoreRefused({ reason: "KeyRejected", detail: "" }), new StoreRefused({ reason: "Damaged", detail: "" }), new StoreLocked({ cause: "Malformed" })];
    const notRead = [new StoreRefused({ reason: "FutureSchema", detail: "" }), { reason: { cause: { code: 10 } } }, { cause: { code: 5 } }, { reason: { cause: { code: 11 } } }, { cause: { code: 26 } }];
    expect([unreadable, notRead].map((errors) => errors.map((error) => storeStateOf(Exit.fail(error), true)))).toEqual([unreadable.map(() => "unreadable"), notRead.map(() => "unknown")]);
    expect([storeStateOf(locked, true), storeStateOf(keyMissing, true), storeStateOf(Exit.succeed(undefined), true), storeStateOf(keyMissing, false), storeStateOf(locked, false)]).toEqual([
      "locked",
      "key_missing",
      "ready",
      "unknown",
      "unknown",
    ]);
  });
});

describe("credential ids", () => {
  test("ids are lower case, keep accounts that differ in case alone apart and keep a delimiter in an account inside its segment", () => {
    const ids = ["Acme", "acme", "a/b", "ACME"].map((account) => credentialId(refOf(account)));
    expect(ids.every((id) => id === id.toLowerCase())).toBe(true);
    expect(new Set(ids).size).toBe(4);
    expect(ids.map((id) => id.split("/").length)).toEqual([4, 4, 4, 4]);
  });
});

describe("the layer per system", () => {
  test("darwin refuses every lookup and creation with BLOCKED-MAC-CARRIER and loads no native layer, and linux loads its layer once", async () => {
    const loads = { linux: 0, win32: 0 };
    const loaders = {
      linux: async () => ((loads.linux += 1), scripted([]).layer),
      win32: async () => ((loads.win32 += 1), scripted([]).layer),
    };
    const ask = (platform: string) =>
      Effect.runPromise(Effect.flatMap(Credentials, (credentials) => Effect.all([credentials.lookup(refOf("a")), credentials.create(refOf("a"), keyOf(1))])).pipe(Effect.provide(layerFor(platform, loaders))));
    expect(await ask("darwin")).toEqual([unavailable("BLOCKED-MAC-CARRIER"), unavailable("BLOCKED-MAC-CARRIER")]);
    expect(loads).toEqual({ linux: 0, win32: 0 });
    expect((await ask("linux"))[0]).toEqual(missing);
    expect(loads).toEqual({ linux: 1, win32: 0 });
  });

  test("darwin removes no key and reports BLOCKED-MAC-CARRIER, and a removal through it fails locked instead of reading removed", async () => {
    const removed = await Effect.runPromise(Effect.flatMap(Credentials, (credentials) => credentials.remove(refOf("a"))).pipe(Effect.provide(layerFor("darwin"))));
    const through = await Effect.runPromise(Effect.flip(Effect.flatMap(Credentials, (credentials) => removedWith(credentials)(refOf("a")))).pipe(Effect.provide(layerFor("darwin"))));
    expect({ removed, through: through.cause }).toEqual({ removed: unavailable("BLOCKED-MAC-CARRIER"), through: "BLOCKED-MAC-CARRIER" });
  });
});
