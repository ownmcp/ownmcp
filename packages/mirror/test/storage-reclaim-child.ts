import { existsSync } from "node:fs";
import path from "node:path";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import { keyFor } from "../credential.ts";
import { makeMirror, mirrorMigrations } from "../mirror.ts";
import { makeReclaimer, ownerAdmits } from "../storage-reclaim.ts";
import { open } from "../store.ts";
import { handlesAt, makeLog, observation, openFence, runLifetime, storeFile, vaultOf } from "./lifetime-support.ts";
import { installed, migrationCopyOf, mirrorRootOf, refs, secret, selectedIn } from "./storage-support.ts";

const [installation, step, chosen] = Bun.argv.slice(2);
if (installation === undefined || (step !== "seed" && step !== "reclaim" && step !== "retry" && step !== "recover")) {
  process.stderr.write("usage: bun storage-reclaim-child.ts <installation> seed|reclaim|retry|recover [id]\n");
  process.exit(2);
}

const mirror = path.join(installation, "mirror");
const killed = Effect.sync(() => process.kill(process.pid, "SIGKILL"));
const say = (line: string) => Effect.sync(() => process.stdout.write(`${line}\n`));

await runLifetime(
  makeLog(),
  vaultOf(refs),
  Effect.gen(function* () {
    if (step === "seed") {
      yield* installed(installation);
      yield* openFence(installation, "fresh");
      const key = yield* keyFor({ purpose: "mirror", account: "a", generation: "g1" }, "retained");
      const sql = yield* open({ path: migrationCopyOf(mirror, "a", "g1"), key, identity: "a", generation: "retained", migrations: mirrorMigrations });
      const copy = yield* makeMirror().pipe(Effect.provideService(SqlClient.SqlClient, sql));
      yield* copy.put(observation("copy-write", "a write into the open migration copy"));
      yield* say("held");
      return yield* killed;
    }
    const fence = yield* openFence(installation, "retained");
    yield* Effect.scoped(
      Effect.gen(function* () {
        const handles = yield* handlesAt(mirror, fence, [refs[0], refs[2]], makeLog());
        let first = true;
        const reclaimer = makeReclaimer({
          root: mirrorRootOf(installation),
          secret,
          ledger: path.join(installation, "storage", "reclaim"),
          installation,
          lease: handles,
          owners: fence,
          selected: selectedIn(mirror),
          usable: (account, generation) => Effect.sync(() => existsSync(storeFile(mirror, account, generation))),
          ...(step === "reclaim"
            ? {
                at: (file: string) =>
                  first
                    ? Effect.andThen(
                        Effect.sync(() => {
                          first = false;
                        }),
                        Effect.andThen(say(`unlinked ${path.relative(installation, file)}`), killed),
                      )
                    : Effect.void,
              }
            : {}),
        });
        if (step === "reclaim") {
          const selection = (yield* reclaimer.selections).find((entry) => entry.kind === "migrationCopy");
          if (selection === undefined) return yield* say("no migration copy");
          yield* say(`id ${selection.id}`);
          yield* reclaimer.reclaim([selection.id], ownerAdmits);
          return;
        }
        yield* say(JSON.stringify(step === "recover" ? yield* reclaimer.recovered : yield* reclaimer.reclaim([chosen ?? ""], ownerAdmits)));
      }),
    );
  }),
);
