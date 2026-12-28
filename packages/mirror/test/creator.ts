import { createHash } from "node:crypto";
import { existsSync, writeFileSync } from "node:fs";
import path from "node:path";
import { Effect, Redacted } from "effect";
import { keyBytes } from "../store.ts";
import { Credentials } from "../credential.ts";
import { layerWindows } from "../credential-windows.ts";

const [account = "", role = "", directory = ""] = Bun.argv.slice(2);
const marker = (name: string) => path.join(directory, name);
const signal = (name: string) => Effect.sync(() => writeFileSync(marker(name), ""));
const waitFor = (name: string) =>
  Effect.promise(async () => {
    for (const end = Date.now() + 3_000; Date.now() < end && !existsSync(marker(name)); ) await Bun.sleep(20);
  });

const hooks =
  role === "first"
    ? { afterRead: Effect.andThen(signal("first-read"), waitFor("second-read")), afterReadBack: signal("first-done") }
    : { afterRead: Effect.andThen(signal("second-read"), waitFor("first-done")) };

const lookup = await Effect.runPromise(
  Effect.flatMap(Credentials, (credentials) => credentials.create({ purpose: "mirror", account, generation: "race" }, crypto.getRandomValues(new Uint8Array(keyBytes)))).pipe(
    Effect.provide(layerWindows({ ...hooks, bound: "30 seconds" })),
  ),
);

process.stdout.write(`${JSON.stringify(lookup._tag === "Found" ? { _tag: "Found", digest: createHash("sha256").update(Redacted.value(lookup.key)).digest("hex") } : lookup)}\n`);
