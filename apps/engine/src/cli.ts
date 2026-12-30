import type { Caller } from "@ownmcp.dev/actions/client";
import type { CatalogError } from "@ownmcp.dev/contracts/errors";
import { Console, Effect } from "effect";
import type { Declared } from "@ownmcp.dev/actions/registry";
import type { RpcGroup } from "effect/rpc";
import { endpoint } from "./endpoint.ts";
import { callerOver } from "./rpc.ts";
import { commandWindow, reach } from "./shim.ts";

const notRunning: CatalogError = { _tag: "DesktopAppNotRunning" };

const saysItStillWaits = Effect.andThen(Effect.sleep("10 seconds"), Effect.andThen(Console.error("Still waiting for OwnMCP."), Effect.never));

const reached = Effect.raceFirst(reach(endpoint, commandWindow), saysItStillWaits);

export const callEngine =
  <Rpcs extends Declared>(group: RpcGroup.RpcGroup<Rpcs>) =>
  (...[name, input]: Parameters<Caller>) =>
  Effect.scoped(
    Effect.gen(function* () {
      const { duplex } = yield* Effect.acquireRelease(reached, ({ duplex }) => Effect.sync(duplex.destroy)).pipe(Effect.catchTag("DesktopAppNotRunning", () => Effect.fail(notRunning)));
      const call = yield* callerOver(duplex, group, "command");
      return yield* call(name, input);
    }),
  );
