import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { Effect, Layer } from "effect";
import { Reactivity } from "effect/reactivity";
import { SqlClient } from "effect/sql";
import { Carrier, type CarrierUnavailable, carrierAt } from "./carrier.ts";
import { protectedOpen } from "./gate.ts";
import { bodies, carrier, keyOf, optionsOf, scratch, withStore, write } from "./test/support.ts";

const counted = () => {
  const counts = { builds: 0, create: 0, openExisting: 0, keys: 0 };
  const layer = Layer.effect(Carrier)(
    Effect.sync(() => {
      counts.builds += 1;
      return {
        ...carrier,
        create: (file: string, key: Uint8Array) => ((counts.create += 1), carrier.create(file, key)),
        openExisting: (file: string, key: Uint8Array) => ((counts.openExisting += 1), carrier.openExisting(file, key)),
      };
    }),
  );
  const key = Effect.sync(() => ((counts.keys += 1), keyOf(1)));
  return { counts, layer, key };
};

const gated = (file: string, installed?: Layer.Layer<Carrier, CarrierUnavailable>) => {
  const { counts, layer, key } = counted();
  const { key: _, ...options } = optionsOf(file);
  return Effect.runPromise(
    protectedOpen(options, key, installed ?? layer).pipe(
      Effect.flatMap((client) => Effect.provideService(bodies, SqlClient.SqlClient, client)),
      Effect.match({ onFailure: (error) => error, onSuccess: (rows) => ({ _tag: "Opened", rows }) }),
      Effect.scoped,
      Effect.provide(Reactivity.layer),
      Effect.map((outcome) => ({ outcome, counts })),
    ),
  );
};

describe("the protected open", () => {
  test("opens the keyed store through the carrier with one key read", async () => {
    await scratch(async (directory) => {
      const file = path.join(directory, "store.db");
      await withStore(optionsOf(file, { generation: "fresh" }), write("kept"));
      const { outcome, counts } = await gated(file);
      expect(outcome).toEqual({ _tag: "Opened", rows: ["kept"] });
      expect(counts).toEqual({ builds: 1, create: 0, openExisting: 1, keys: 1 });
    });
  });

  test("without an addon at the installed path refuses with CarrierUnavailable Absent before the key is read", async () => {
    await scratch(async (directory) => {
      const file = path.join(directory, "store.db");
      const { outcome, counts } = await gated(file, Layer.effect(Carrier)(carrierAt(path.join(directory, "ownmcp-sqlcipher.node"))));
      expect(outcome).toMatchObject({ _tag: "CarrierUnavailable", reason: "Absent" });
      expect(counts.keys).toBe(0);
      expect(fs.existsSync(file)).toBe(false);
    });
  });
});
