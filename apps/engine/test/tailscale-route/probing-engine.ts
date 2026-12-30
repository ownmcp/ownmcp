import path from "node:path";
import { Effect } from "effect";
import { Command } from "effect/cli";
import { fencedDaemon, runCommand } from "../../src/engine.ts";
import { probeIssuer } from "../../src/probe-issuer.ts";
import { productToolbox } from "../../src/product.ts";
import { productHost, ServeHost } from "../../src/tailscale-route/serve/host.ts";
import { version } from "../../src/version.ts";
import { platformAt } from "../platform-engine.ts";
import { standInHost } from "./stand-in-host.ts";

const folder = process.env["OWNMCP_STAND_IN_TAILSCALE"];
if (folder === undefined || Bun.which("tailscale") !== path.join(folder, "tailscale")) throw new Error("OWNMCP_STAND_IN_TAILSCALE names no folder with the first tailscale on the PATH.");
const args = process.argv.slice(2);
const { command, isMeasured } = productHost;
const probe = probeIssuer(({ folder: installation, target, route }) => fencedDaemon(productToolbox, platformAt(installation).place, { target, route }));
process.on("SIGUSR2", () => {
  setTimeout(() => {
    throw new RangeError("planted");
  }, 0);
});
await runCommand(Command.runWith(Command.make("ownmcp-engine").pipe(Command.withSubcommands([Command.make("probe").pipe(Command.withSubcommands([probe]))])), { version })(args).pipe(Effect.provideService(ServeHost, standInHost(folder, { command, isMeasured }))), args);
