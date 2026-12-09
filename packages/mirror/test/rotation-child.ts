import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { Effect } from "effect";
import type { CredentialRef } from "../credential.ts";
import { makeRotator, type RotationStep, selected } from "../rotation.ts";
import { open } from "../store.ts";
import { mirrorMigrations } from "../mirror.ts";
import { handlesAt, makeLog, markerBody, observation, openFence, outcome, runLifetime, seeded, storeFile, vaultOf } from "./lifetime-support.ts";

const [root, step, kill = "none"] = Bun.argv.slice(2);
if (root === undefined || (step !== "seed" && step !== "rotate" && step !== "sealed" && step !== "write" && step !== "check")) {
  process.stderr.write("usage: bun rotation-child.ts <root> seed|rotate|sealed|write|check [kill step]\n");
  process.exit(2);
}

const refs = [
  ["a", "g1"],
  ["b", "g1"],
] as const;
const vaultFile = path.join(root, "vault.json");
const vault = vaultOf(refs);
const oldKey = vault.keys.get("a/g1");
if (existsSync(vaultFile)) {
  vault.keys.clear();
  for (const [ref, hex] of Object.entries(JSON.parse(readFileSync(vaultFile, "utf8")) as Record<string, string>)) vault.keys.set(ref, Buffer.from(hex, "hex"));
}
const saved = Effect.sync(() => writeFileSync(vaultFile, JSON.stringify(Object.fromEntries([...vault.keys].map(([ref, key]) => [ref, Buffer.from(key).toString("hex")])))));
const log = makeLog();

const removeCredential = (ref: CredentialRef) => Effect.andThen(Effect.sync(() => vault.keys.delete(`${ref.account}/${ref.generation}`)), (removed) => Effect.as(saved, removed));

const killed = (at: RotationStep) =>
  Effect.gen(function* () {
    if (at !== kill) return;
    yield* saved;
    process.stdout.write(`killed-after-${at}\n`);
    process.kill(process.pid, "SIGKILL");
  });

await runLifetime(
  log,
  vault,
  Effect.gen(function* () {
    if (step === "seed") {
      yield* seeded(root, refs);
      yield* openFence(root, "fresh");
      yield* saved;
      return;
    }
    const fence = yield* openFence(root, "retained");
    const generation = (yield* selected(path.join(root, "a")))?.generation ?? "g1";
    yield* Effect.scoped(
      Effect.gen(function* () {
        const handles = yield* handlesAt(root, fence, [["a", generation], ["b", "g1"]], log);
        const rotator = makeRotator({ handles, fence, migrations: mirrorMigrations, directoryOf: (account) => path.join(root, account), fileOf: (account, target) => storeFile(root, account, target), removeCredential, at: killed });
        if (step === "rotate") {
          const rotated = outcome(yield* Effect.exit(rotator.rotate("a", "g1", "g2")));
          yield* saved;
          process.stdout.write(`${JSON.stringify({ rotated })}\n`);
          return;
        }
        if (step === "sealed") {
          chmodSync(path.join(root, "a"), 0o300);
          const rotated = outcome(yield* Effect.exit(rotator.rotate("a", "g1", "g2")));
          chmodSync(path.join(root, "a"), 0o700);
          const connected = outcome(yield* Effect.exit(handles.connect("a")));
          const write = outcome(yield* Effect.exit(handles.borrow("a", ({ mirror }) => mirror.put(observation("marker-late", "late change zebra")))));
          yield* saved;
          process.stdout.write(`${JSON.stringify({ rotated, connected, write })}\n`);
          return;
        }
        if (step === "write") {
          yield* handles.borrow("a", ({ mirror }) => mirror.put(observation("marker-late", "late change zebra")));
          process.stdout.write("written\n");
          process.kill(process.pid, "SIGKILL");
        }
        const recovered = yield* rotator.recovered;
        const read = (id: string) => Effect.map(Effect.exit(handles.borrow("a", ({ mirror }) => mirror.get("message", id))), (exit) => (exit._tag === "Success" ? exit.value?.body : outcome(exit)));
        const oldKeyOnNew = existsSync(storeFile(root, "a", "g2"))
          ? yield* Effect.scoped(open({ path: storeFile(root, "a", "g2"), key: oldKey, identity: "a", generation: "retained", migrations: mirrorMigrations })).pipe(
              Effect.match({ onFailure: (error) => (error._tag === "StoreRefused" ? error.reason : error._tag), onSuccess: () => "opened" }),
            )
          : null;
        const report = {
          recovered,
          selector: (yield* selected(path.join(root, "a")))?.generation ?? null,
          marker: (yield* read("marker-a-g1")) === markerBody("a", "g1"),
          late: (yield* read("marker-late")) ?? null,
          files: { g1: existsSync(storeFile(root, "a", "g1")), g2: existsSync(storeFile(root, "a", "g2")) },
          credentials: { g1: vault.keys.has("a/g1"), g2: vault.keys.has("a/g2") },
          oldKeyOnNew,
          b: yield* handles.borrow("b", ({ mirror }) => Effect.map(mirror.get("message", "marker-b-g1"), (row) => row?.body === markerBody("b", "g1"))),
        };
        process.stdout.write(`${JSON.stringify(report)}\n`);
      }),
    );
  }),
);
