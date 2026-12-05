import * as fs from "node:fs";
import { carrier, keyOf } from "./load.ts";

const [created, existing] = process.argv.slice(2);
const outcome = (run: () => unknown) => {
  try {
    run();
    return "opened";
  } catch (error) {
    return String((error as { operation?: string }).operation ?? (error as Error).message);
  }
};
const before = fs.readFileSync(existing);
console.log(
  JSON.stringify({
    create: outcome(() => carrier.create(created, keyOf(1))),
    createdExists: fs.existsSync(created) && fs.statSync(created).size > 0,
    open: outcome(() => carrier.openExisting(existing, keyOf(1))),
    existingUnchanged: Buffer.compare(before, fs.readFileSync(existing)) === 0,
  }),
);
