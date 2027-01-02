import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { compiled, engineEntry, executable } from "./build.ts";
import { isolatedEnvironment, run } from "./test/harness.ts";

const end = performance.now() + 120_000;
const counts = { rounds: 0, held: 0 };
while (performance.now() < end) {
  const directory = mkdtempSync(path.join(tmpdir(), "ownmcp-measure-"));
  const outfile = path.join(directory, executable("ownmcp-engine"));
  await compiled(engineEntry, outfile);
  const starts = counts.rounds % 2 === 0;
  if (starts) await run([outfile, "probe", "carrier"], { env: { ...isolatedEnvironment(), OWNMCP_PROBE: "" }, timeoutMs: 60_000 });
  const from = performance.now();
  counts.rounds += 1;
  for (let tries = 0; ; tries += 1) {
    try {
      rmSync(directory, { recursive: true, force: true });
      if (tries > 0) console.log("FREE", Math.round(performance.now() - from), "ms after", tries, "tries");
      break;
    } catch (error) {
      if (tries === 0) {
        counts.held += 1;
        const listing = Bun.spawnSync([process.execPath, path.join(import.meta.dir, "../../packages/browser/test/holders.ts"), directory]);
        console.log("HELD", starts ? "started" : "only built", String(error), "by", listing.stdout.toString().trim() || "nobody found");
      }
      if (performance.now() - from > 20_000) throw error;
      await Bun.sleep(5);
    }
  }
}
console.log("COUNTS", JSON.stringify(counts));
process.exit(0);
