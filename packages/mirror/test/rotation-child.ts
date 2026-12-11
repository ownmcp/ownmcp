import { chmodSync, existsSync, readFileSync, writeFileSync, writeSync } from "node:fs";
const started = performance.now();
const trace = (label: string) => { try { writeSync(2, `[probe ${process.pid} ${Bun.argv[3]} +${Math.round(performance.now() - started)}ms] ${label}\n`); } catch {} };
trace("start");
setInterval(() => trace("beat"), 2000).unref();
process.on("exit", (code) => trace(`exit ${code}`));
import path from "node:path";
import { Cause, Effect, Exit, Option } from "effect";
import type { CredentialRef } from "../credential.ts";
import { makeEraser, ownedParts } from "../erase.ts";
import { makeMigrator } from "../migrate.ts";
import { makeRotator, type RotationStep, selected } from "../rotation.ts";
import { volumeGrowth } from "../storage-authority.ts";
import { fillingGrowth, fixedGrowth } from "./support.ts";
import { open } from "../store.ts";
import { mirrorMigrations } from "../mirror.ts";
import { handlesAt, makeLog, markerBody, observation, openFence, outcome, runLifetime, seeded, storeFile, vaultOf } from "./lifetime-support.ts";

const [root, step, kill = "none", away] = Bun.argv.slice(2);
const steps = ["seed", "rotate", "rotate-b", "refused", "exhausted", "sealed", "sealed-migrate", "sealed-erase", "write", "check"] as const;
if (root === undefined || !steps.some((known) => known === step)) {
  process.stderr.write(`usage: bun rotation-child.ts <root> ${steps.join("|")} [kill step]\n`);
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
trace("loaded");

const removeCredential = (ref: CredentialRef) => Effect.andThen(Effect.sync(() => trace(`removeCredential ${ref.generation}`)), () => Effect.andThen(Effect.sync(() => vault.keys.delete(`${ref.account}/${ref.generation}`)), (removed) => Effect.as(saved, removed)));

const killed = (at: RotationStep) =>
  Effect.gen(function* () {
    trace(`at ${at}`);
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
    const opened = yield* openFence(root, "retained");
    const fence = Object.fromEntries(Object.entries(opened).map(([name, value]) => [name, Effect.isEffect(value) ? Effect.ensuring(Effect.andThen(Effect.sync(() => trace(`fence ${name} begin`)), value), Effect.sync(() => trace(`fence ${name} end`))) : (...args: Array<unknown>) => Effect.ensuring(Effect.andThen(Effect.sync(() => trace(`fence ${name} begin`)), (value as (...a: Array<unknown>) => Effect.Effect<unknown>)(...args)), Effect.sync(() => trace(`fence ${name} end`)))])) as unknown as typeof opened;
    trace("fence opened");
    const generation = (yield* selected(path.join(root, "a")))?.generation ?? "g1";
    yield* Effect.scoped(
      Effect.gen(function* () {
        const handles = yield* handlesAt(root, fence, [["a", generation], ["b", "g1"]], log);
        const rotator = makeRotator({ handles, fence, migrations: mirrorMigrations, directoryOf: (account) => path.join(root, account), fileOf: (account, target) => storeFile(step === "exhausted" && target === "g2" && away !== undefined ? away : root, account, target), growth: step === "exhausted" ? fillingGrowth(yield* fixedGrowth([root], 2 ** 40), away ?? root) : yield* (step === "refused" ? fixedGrowth([root], 4096) : volumeGrowth([root])), removeCredential, at: killed });
        if (step === "rotate" || step === "rotate-b" || step === "refused" || step === "exhausted") {
          trace("rotate begin");
          const exit = yield* Effect.exit(rotator.rotate(step === "rotate-b" ? "b" : "a", "g1", "g2"));
          trace("rotate end");
          const rotated = outcome(exit);
          yield* saved;
          const failure = Exit.isFailure(exit) ? Option.getOrUndefined(Cause.findErrorOption(exit.cause)) : undefined;
          process.stdout.write(`${JSON.stringify(step === "exhausted" ? { rotated, failure } : { rotated })}\n`);
          trace("written result");
          return;
        }
        if (step === "sealed" || step === "sealed-migrate" || step === "sealed-erase") {
          chmodSync(path.join(root, "a"), 0o300);
          const rotated = outcome(yield* Effect.exit(rotator.rotate("a", "g1", "g2")));
          chmodSync(path.join(root, "a"), 0o700);
          const write = Effect.map(Effect.exit(handles.borrow("a", ({ mirror }) => mirror.put(observation("marker-late", "late change zebra")))), outcome);
          if (step === "sealed") {
            const connected = outcome(yield* Effect.exit(handles.connect("a")));
            process.stdout.write(`${JSON.stringify({ rotated, connected, write: yield* write })}\n`);
          }
          if (step === "sealed-migrate") {
            const migrator = makeMigrator({ handles, migrations: mirrorMigrations, fileOf: (account, generation) => storeFile(root, account, generation), growth: yield* volumeGrowth([root]) });
            const migrated = outcome(yield* Effect.exit(migrator.migrate("a", "g1")));
            process.stdout.write(`${JSON.stringify({ rotated, migrated, write: yield* write })}\n`);
          }
          if (step === "sealed-erase") {
            const eraser = makeEraser({ handles, fence, storeOf: (account, generation) => storeFile(root, account, generation), directoryOf: (account) => path.join(root, account), removeCredential });
            const erased = outcome(yield* Effect.exit(eraser.erase("a", "g1", ownedParts)));
            process.stdout.write(`${JSON.stringify({ rotated, erased, erasure: (yield* Effect.orDie(fence.erasure("a", "g1"))) ?? null })}\n`);
          }
          yield* saved;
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
trace("lifetime done");
