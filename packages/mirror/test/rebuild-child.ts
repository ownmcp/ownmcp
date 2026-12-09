import { Effect } from "effect";
import { mirrorMigrations } from "../mirror.ts";
import { mirrorAt, runMirror } from "./mirror-support.ts";

const [file, halt] = Bun.argv.slice(2);
if (file === undefined || halt === undefined) {
  process.stderr.write("usage: bun rebuild-child.ts <file> <commit point>\n");
  process.exit(2);
}

const settled = await runMirror(
  Effect.gen(function* () {
    const { mirror } = yield* mirrorAt(file, "retained", mirrorMigrations, { atCommitPoint: (point) => (point === halt ? Effect.sync(() => process.kill(process.pid, "SIGKILL")) : Effect.void) });
    return yield* mirror.settled;
  }),
);

process.stdout.write(`${JSON.stringify({ settled })}\n`);
