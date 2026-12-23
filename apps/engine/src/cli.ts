import type { Caller } from "@ownmcp/actions/client";
import type { CatalogError } from "@ownmcp/contracts/errors";
import { Effect } from "effect";
import type { Declared } from "@ownmcp/actions/registry";
import type { RpcGroup } from "effect/rpc";
import { endpoint } from "./endpoint.ts";
import { callerOver } from "./rpc.ts";
import { reach } from "./shim.ts";

const notRunning: CatalogError = { _tag: "DesktopAppNotRunning" };

export const callEngine =
  <Rpcs extends Declared>(group: RpcGroup.RpcGroup<Rpcs>) =>
  (...[name, input]: Parameters<Caller>) =>
  Effect.scoped(
    Effect.gen(function* () {
      const { duplex } = yield* Effect.acquireRelease(reach(endpoint), (reached) => Effect.sync(reached.duplex.destroy)).pipe(Effect.catchTag("DesktopAppNotRunning", () => Effect.fail(notRunning)));
      const call = yield* callerOver(duplex, group, "command");
      return yield* call(name, input);
    }),
  );
