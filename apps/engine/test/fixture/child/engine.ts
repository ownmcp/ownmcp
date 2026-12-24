import type { Endpoint } from "../../../src/endpoint.ts";
import { chromeEnrolment, enrolled, platformAt, runDaemon, shifted, sourceWith } from "../../platform-engine.ts";

const [root, target, ahead, ...accounts] = process.argv.slice(2);
if (root === undefined || target === undefined || ahead === undefined) process.exit(2);
const endpoint: Endpoint = JSON.parse(target);
const time = shifted();
time.at(new Date(Date.now() + Number(ahead)).toISOString());
const source = sourceWith(accounts.map((account) => enrolled(account)));
const engine = runDaemon(platformAt(root).place, endpoint, undefined, chromeEnrolment(root, source).enrolment, time.clock);
const ended = await Promise.race([engine.announced.then(() => undefined), engine.exit]);
if (ended !== undefined) process.exit(1);
console.log("listening");
await engine.exit;
