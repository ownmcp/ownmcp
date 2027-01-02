import { Effect } from "effect";
import { storeWorker } from "../store-thread.ts";
import type { Request } from "../store-worker.ts";
import { optionsOf, withStore, writtenLarge } from "./support.ts";

const [file, pause] = Bun.argv.slice(2);
if (file === undefined || pause === undefined) {
  process.stderr.write("usage: bun log-child.ts <file> <milliseconds>\n");
  process.exit(2);
}

const worker = () => {
  const own = storeWorker();
  const send = own.postMessage.bind(own);
  return Object.assign(own, {
    postMessage: (request: Request, transfer: Array<Bun.Transferable>) => {
      send(request, transfer);
      Bun.sleepSync(Number(pause));
      process.kill(process.pid, "SIGKILL");
    },
  });
};

await withStore(
  optionsOf(file, { generation: "fresh", worker }),
  Effect.gen(function* () {
    for (let turn = 0; turn < 1_000; turn += 1) {
      yield* writtenLarge(turn);
      process.stdout.write(`${turn}\n`);
    }
  }),
);
