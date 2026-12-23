import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { Effect } from "effect";
import type { CredentialRef } from "../credential.ts";
import { type ClassOutcome, makeEraser, ownedParts } from "../erase.ts";
import { handlesAt, makeLog, markerBody, openFence, outcome, runLifetime, seeded, storeFile, vaultOf } from "./lifetime-support.ts";

const [root, step] = Bun.argv.slice(2);
if (root === undefined || (step !== "seed" && step !== "erase" && step !== "connect" && step !== "retry")) {
  process.stderr.write("usage: bun erase-child.ts <root> seed|erase|connect|retry\n");
  process.exit(2);
}

const refs = [
  ["a", "g1"],
  ["b", "g1"],
] as const;
const removalsFile = path.join(root, "credential-removals.json");
const removals: Array<string> = existsSync(removalsFile) ? (JSON.parse(readFileSync(removalsFile, "utf8")) as Array<string>) : [];
const log = makeLog();
const vault = vaultOf(refs);
for (const removed of removals) vault.keys.delete(removed);

const removeCredential = (ref: CredentialRef) =>
  Effect.sync(() => {
    const text = `${ref.account}/${ref.generation}`;
    if (!vault.keys.delete(text)) return false;
    removals.push(text);
    writeFileSync(removalsFile, JSON.stringify(removals));
    return true;
  });

const removedBy = (outcomes: ReadonlyArray<ClassOutcome>) => outcomes.reduce((total, outcome) => total + (outcome._tag === "Erased" ? outcome.removed : 0), 0);

const kill = Effect.sync(() => {
  process.stdout.write("after-intent\n");
  process.kill(process.pid, "SIGKILL");
});

const eraserOf = (handles: Effect.Success<ReturnType<typeof handlesAt>>, fence: Effect.Success<ReturnType<typeof openFence>>, afterIntent: boolean) =>
  makeEraser({
    handles,
    fence,
    storeOf: (account, generation) => storeFile(root, account, generation),
    directoryOf: (account) => path.join(root, account),
    removeCredential,
    ...(afterIntent ? { afterIntent: () => kill } : {}),
  });

await runLifetime(
  log,
  vault,
  Effect.gen(function* () {
    if (step === "seed") {
      yield* seeded(root, refs);
      yield* openFence(root, "fresh");
      writeFileSync(path.join(root, "a", "log.txt"), "unselected log of a");
      return;
    }
    const fence = yield* openFence(root, "retained");
    yield* Effect.scoped(
      Effect.gen(function* () {
        const handles = yield* handlesAt(root, fence, refs, log);
        const eraser = eraserOf(handles, fence, step === "erase");
        if (step === "erase") {
          yield* eraser.erase("a", ownedParts);
          return;
        }
        const bRow = handles.borrow("b", ({ mirror }) => Effect.map(mirror.get("message", "marker-b-g1"), (row) => row?.body === markerBody("b", "g1")));
        if (step === "connect") {
          const connect = outcome(yield* Effect.exit(handles.connect("a")));
          const borrow = outcome(yield* Effect.exit(handles.borrow("a", ({ mirror }) => mirror.get("message", "marker-a-g1"))));
          process.stdout.write(`${JSON.stringify({ connect, borrow, bRow: yield* bRow })}\n`);
          return;
        }
        const recovered = (yield* eraser.recovered).map(removedBy);
        const requested = removedBy(yield* eraser.erase("a", ownedParts));
        process.stdout.write(`${JSON.stringify({ recovered, requested, removals, aLog: existsSync(path.join(root, "a", "log.txt")), bRow: yield* bRow })}\n`);
      }),
    );
  }),
);
