import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { Effect } from "effect";
import { Credentials, unavailable } from "./credential.ts";
import { layerLinux } from "./credential-linux.ts";
import { keyOf, scratch } from "./test/support.ts";

describe.skipIf(process.platform !== "linux")("the Secret Service layer setup", () => {
  test("a regular file at the lock directory reads locked Indeterminate instead of failing the creation", async () => {
    await scratch(async (runtime) => {
      writeFileSync(path.join(runtime, "ownmcp"), "");
      const previous = process.env["XDG_RUNTIME_DIR"];
      process.env["XDG_RUNTIME_DIR"] = runtime;
      try {
        const outcome = await Effect.runPromise(
          Effect.flatMap(Credentials, (credentials) => credentials.create({ purpose: "mirror", account: "setup", generation: "g1" }, keyOf(1))).pipe(Effect.provide(layerLinux({ bound: "2 seconds" }))),
        );
        expect(outcome).toEqual(unavailable("Indeterminate"));
      } finally {
        if (previous === undefined) delete process.env["XDG_RUNTIME_DIR"];
        else process.env["XDG_RUNTIME_DIR"] = previous;
      }
    });
  });
});
