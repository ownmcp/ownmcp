import { writeSync } from "node:fs";
import { RecipeVersion } from "@ownmcp.dev/format/registry";
import { Effect, Layer } from "effect";
import { bridgeStops } from "../../src/bridge/stops.ts";
import { AccountLease } from "../../src/dispatch.ts";
import { integration, scriptedLease } from "../platform-engine.ts";
import { engineAt } from "../saved-accounts.ts";

const [root = "", account = ""] = process.argv.slice(2);

const { lease } = scriptedLease(() => Effect.die(new Error("No account of this test calls its site.")));
const killed = Effect.sync(() => {
  writeSync(1, "ended\n");
  process.kill(process.pid, "SIGKILL");
});

const engine = await engineAt(root, { bridges: bridgeStops([{ id: integration, version: RecipeVersion.make("1.0.0") }]), lease: Layer.succeed(AccountLease)({ ...lease, retire: () => killed }) });
await engine.disconnect(account);
console.log("done");
