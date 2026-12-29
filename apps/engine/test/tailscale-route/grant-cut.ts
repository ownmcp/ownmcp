import { writeSync } from "node:fs";
import { Effect } from "effect";
import { registrations } from "./harness.ts";
import { issuerAt } from "./issuer.ts";

const [root, stop] = process.argv.slice(2);
if (root === undefined || stop === undefined) process.exit(2);

let commits: number | undefined;
let isDue = false;

const killedAt = (point: string) => {
  if (point !== stop) return;
  writeSync(1, `killed at commit ${point}\n`);
  process.kill(process.pid, "SIGKILL");
};

const { issuer, run } = await issuerAt(root, {
  executed: (_, statement) => {
    if (commits === undefined) return;
    if (isDue) killedAt(`${commits} after`);
    isDue = statement === "COMMIT";
    if (!isDue) return;
    commits += 1;
    killedAt(`${commits} before`);
  },
});
commits = 0;
const { rights } = await run(Effect.flatMap(issuer.regrant(registrations.A, (saved) => Effect.succeed({ ...saved, newTools: "off" as const })), Effect.fromOption));
writeSync(1, `changed to ${rights?.grant.newTools}\n`);
process.exit(0);
