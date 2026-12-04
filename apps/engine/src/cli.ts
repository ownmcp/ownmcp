import type { Caller } from "@ownmcp/actions/client";
import type { CatalogError } from "@ownmcp/contracts/errors";
import { Effect } from "effect";
import { endpoint } from "./endpoint.ts";
import { callerOver } from "./rpc.ts";
import { reach } from "./shim.ts";

const notRunning: CatalogError = { _tag: "DesktopAppNotRunning" };

export const callEngine = (...[name, input]: Parameters<Caller>) =>
  Effect.scoped(
    Effect.gen(function* () {
      const target = yield* endpoint;
      const duplex = yield* Effect.acquireRelease(reach(target), (opened) => Effect.sync(opened.destroy)).pipe(Effect.catchTag("DesktopAppNotRunning", () => Effect.fail(notRunning)));
      const call = yield* callerOver(duplex);
      return yield* call(name, input);
    }),
  );
