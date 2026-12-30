import { Schema } from "effect";
import { journalFile } from "../src/platform.ts";
import { lookupEnrolment, lookupService, Messages } from "./lookup-integration.ts";
import { platformAt, runDaemon, testEndpoint } from "./platform-engine.ts";

const [root = "", sockets = "", kept = "[]"] = Bun.argv.slice(2);
const service = lookupService(Schema.decodeUnknownSync(Messages)(kept));
const journal = journalFile(root);
let settled = 0;
const { place } = platformAt(root, {
  executed: (file, statement) => {
    if (file !== journal || !/^\s*UPDATE claim SET state = \?, outcome = \?/u.test(statement)) return;
    settled += 1;
    if (settled === 2) process.kill(process.pid, "SIGKILL");
  },
});
const target = testEndpoint(sockets);
const daemon = runDaemon(place, target, undefined, lookupEnrolment(service));
await daemon.announced;
process.stdout.write(`${JSON.stringify(target)}\n`);
