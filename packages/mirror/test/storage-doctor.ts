import { Effect } from "effect";
import { storageReport } from "../storage-doctor.ts";

const [installation] = Bun.argv.slice(2);
if (installation === undefined) {
  process.stderr.write("usage: bun storage-doctor.ts <installation>\n");
  process.exit(2);
}

process.stdout.write(`${JSON.stringify(await Effect.runPromise(storageReport(installation)))}\n`);
