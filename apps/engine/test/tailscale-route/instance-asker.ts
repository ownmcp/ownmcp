import { Effect, Option } from "effect";
import { productHost } from "../../src/tailscale-route/serve/host.ts";

const answers = await Effect.runPromise(Effect.forEach(process.argv.slice(2), (host) => Effect.map(productHost.instanceAt(host), Option.getOrNull)));
process.stdout.write(JSON.stringify(answers));
process.exit(0);
