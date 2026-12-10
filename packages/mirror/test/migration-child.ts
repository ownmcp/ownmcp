import { existsSync } from "node:fs";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import { keyFor } from "../credential.ts";
import { mirrorAcquire } from "../lifetime.ts";
import { copyOf, makeMigrator } from "../migrate.ts";
import { volumeGrowth } from "../storage-authority.ts";
import { opened } from "../store.ts";
import { handlesAt, makeLog, markerBody, openFence, runLifetime, seeded, storeFile, vaultOf } from "./lifetime-support.ts";
import { chainSet, foldedHits, history } from "./migration-sets.ts";

const [root, step] = Bun.argv.slice(2);
if (root === undefined || (step !== "seed" && step !== "kill-inside" && step !== "kill-partial" && step !== "kill-after" && step !== "inspect" && step !== "migrate")) {
  process.stderr.write("usage: bun migration-child.ts <root> seed|kill-inside|kill-partial|kill-after|inspect|migrate\n");
  process.exit(2);
}

const refs = [
  ["a", "g1"],
  ["b", "g1"],
] as const;
const log = makeLog();
const vault = vaultOf(refs);
const file = storeFile(root, "a", "g1");

const kill = (label: string) =>
  Effect.sync(() => {
    process.stdout.write(`killed-${label}\n`);
    process.kill(process.pid, "SIGKILL");
  });

const migrations = chainSet(step === "kill-inside" ? kill("inside") : Effect.void);

await runLifetime(
  log,
  vault,
  Effect.gen(function* () {
    if (step === "seed") {
      yield* seeded(root, refs);
      yield* openFence(root, "fresh");
      return;
    }
    if (step === "inspect") {
      const key = yield* keyFor({ purpose: "mirror", account: "a", generation: "g1" }, "retained");
      const sql = yield* opened({ path: file, key, identity: "a", generation: "retained", migrations });
      process.stdout.write(`${JSON.stringify({ history: yield* Effect.provideService(history, SqlClient.SqlClient, sql), copy: existsSync(copyOf(file)) })}\n`);
      return;
    }
    const fence = yield* openFence(root, "retained");
    yield* Effect.scoped(
      Effect.gen(function* () {
        const handles = yield* handlesAt(root, fence, refs, log, { acquire: mirrorAcquire((account, generation) => storeFile(root, account, generation), "linux", migrations) });
        const migrator = makeMigrator({ handles, migrations, fileOf: (account, generation) => storeFile(root, account, generation), growth: yield* volumeGrowth([root]), at: (point) => (point === "committed" && step === "kill-after" ? kill("after") : point === "partial" && step === "kill-partial" ? kill("partial") : Effect.void) });
        yield* migrator.migrate("a", "g1");
        const read = yield* handles.borrow("a", ({ mirror, sql }) =>
          Effect.gen(function* () {
            const row = yield* mirror.get("message", "marker-a-g1");
            return { marker: row?.body === markerBody("a", "g1"), history: yield* Effect.provideService(history, SqlClient.SqlClient, sql), folded: yield* Effect.provideService(foldedHits, SqlClient.SqlClient, sql) };
          }),
        );
        process.stdout.write(`${JSON.stringify({ ...read, copy: existsSync(copyOf(file)) })}\n`);
      }),
    );
  }),
);
