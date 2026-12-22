import { chromeEnrolment, platformAt, runDaemon, sourceWith } from "../../platform-engine.ts";
import { type Origins, recipesAt, signedInAt } from "../harness.ts";

const [root, target, declared, ...accounts] = process.argv.slice(2);
if (root === undefined || target === undefined || declared === undefined) process.exit(2);
const origins: Origins = JSON.parse(declared);
const source = sourceWith(accounts.map((account) => signedInAt(origins, account)));
const engine = runDaemon(platformAt(root).place, JSON.parse(target), undefined, chromeEnrolment(root, source, undefined, recipesAt(origins)).enrolment);
const ended = await Promise.race([engine.announced.then(() => undefined), engine.exit]);
console.log("listening");
if (ended !== undefined) process.exit(1);
await engine.exit;
