import { Effect, Layer } from "effect";
import { dataDirectory } from "../../src/endpoint.ts";
import { fencedDaemon, runCommand } from "../../src/engine.ts";
import { productToolbox } from "../../src/product.ts";
import { ShellControl, SupervisorChannel, supervisorChannel } from "../../src/supervised.ts";
import { ServeHost } from "../../src/tailscale-route/serve/host.ts";
import { platformAt } from "../platform-engine.ts";
import { standInHost } from "./stand-in-host.ts";

const folder = process.env["OWNMCP_STAND_IN_TAILSCALE"];
if (folder === undefined) throw new Error("OWNMCP_STAND_IN_TAILSCALE names no folder.");
const daemonLayer = Layer.succeed(ServeHost)(standInHost(folder));
await runCommand(
  Effect.scoped(
    Effect.gen(function* () {
      const { channel, shell } = yield* supervisorChannel;
      yield* fencedDaemon(productToolbox, platformAt(yield* dataDirectory).place, { daemonLayer }).pipe(Effect.provideService(SupervisorChannel, channel), Effect.provideService(ShellControl, shell));
    }),
  ),
  ["daemon"],
);
