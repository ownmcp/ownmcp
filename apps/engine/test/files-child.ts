import { writeSync } from "node:fs";
import { Effect } from "effect";
import type { Step } from "../src/files/transfer.ts";
import { openFiles, photo, running, serving, wanted } from "./files.ts";

const [root, halt, count] = Bun.argv.slice(2);
if (root === undefined) throw new Error("files-child <root> <step> <count>");

let left = Number(count);

const at = (step: Step) =>
  Effect.sync(() => {
    if (step !== halt || --left > 0) return;
    writeSync(1, "halted\n");
    process.kill(process.pid, "SIGKILL");
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
  });

await running(
  root,
  Effect.flatMap(openFiles(root, { at }), ({ files }) => files.finished(wanted(serving(photo).open))),
);
