import type { Caller } from "@ownmcp/actions/client";
import type { CatalogError } from "@ownmcp/contracts/errors";
import { Effect, Schema } from "effect";
import { actions, type Declared } from "@ownmcp/actions/registry";
import type { RpcGroup } from "effect/rpc";
import { endpoint } from "./endpoint.ts";
import { ClientProfileUnknown } from "./errors.ts";
import { callerOver } from "./rpc.ts";
import { reach } from "./shim.ts";
import { dial } from "./transport.ts";

const notRunning: CatalogError = { _tag: "DesktopAppNotRunning" };

export const callEngine =
  <Rpcs extends Declared>(group: RpcGroup.RpcGroup<Rpcs>) =>
  (...[name, input]: Parameters<Caller>) =>
  Effect.scoped(
    Effect.gen(function* () {
      const target = yield* endpoint;
      const duplex = yield* Effect.acquireRelease(reach(target), (opened) => Effect.sync(opened.destroy)).pipe(Effect.catchTag("DesktopAppNotRunning", () => Effect.fail(notRunning)));
      const call = yield* callerOver(duplex, group);
      return yield* call(name, input);
    }),
  );

const Listed = Schema.Struct({ profiles: Schema.Array(Schema.Struct({ id: Schema.String })) });

const isListed = Schema.is(Listed);

export const knownProfile = (profile: string) =>
  Effect.scoped(
    Effect.gen(function* () {
      const target = yield* endpoint;
      const duplex = yield* Effect.acquireRelease(dial(target), (opened) => Effect.sync(opened.destroy));
      return yield* Effect.orElseSucceed(
        Effect.flatMap(callerOver(duplex, actions), (call) => Effect.timeout(call("client list", {}), "10 seconds")),
        () => undefined,
      );
    }),
  ).pipe(
    Effect.catchTag("EndpointAbsent", () => Effect.succeed(undefined)),
    Effect.flatMap((listed) => (isListed(listed) && !listed.profiles.some(({ id }) => id === profile) ? Effect.fail(new ClientProfileUnknown({ profile })) : Effect.void)),
  );
