import { existsSync } from "node:fs";
import { advance, readApi, type State, statusOf } from "./adapter.ts";
import { networkIdentity } from "./network.ts";

const [stateFile, endpoint, caFile, label] = process.argv.slice(2);
if (stateFile === undefined || endpoint === undefined || caFile === undefined || label === undefined) {
  console.error("Usage: bun scripts/probes/captive/observe.ts <state file> <RFC 8908 API URL> <trusted CA PEM> <step label>");
  process.exit(2);
}
const previous = existsSync(stateFile) ? ((await Bun.file(stateFile).json()) as State) : undefined;
const evidence = await readApi(new URL(endpoint), [await Bun.file(caFile).text()], 5000);
const network = networkIdentity();
const state = advance(previous, network, evidence, new Date());
await Bun.write(stateFile, JSON.stringify(state));
console.log(JSON.stringify({ step: label, platform: process.platform, network, evidence, ...statusOf(state) }));
