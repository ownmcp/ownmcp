import type { Call } from "@ownmcp.dev/actions/cli";
import type { Caller } from "@ownmcp.dev/actions/client";
import { AccountConnectRequest, AccountConnectState } from "@ownmcp.dev/contracts/connect";
import type { CatalogError } from "@ownmcp.dev/contracts/errors";
import { Console, Effect, Schema } from "effect";
import type { Declared } from "@ownmcp.dev/actions/registry";
import type { RpcGroup } from "effect/rpc";
import { type Endpoint, endpoint } from "./endpoint.ts";
import { callerOver } from "./rpc.ts";
import type { Duplex } from "./session.ts";
import { commandWindow, reach } from "./shim.ts";
import { dial } from "./transport.ts";

const notRunning: CatalogError = { _tag: "DesktopAppNotRunning" };

const saysItStillWaits = Effect.andThen(Effect.sleep("10 seconds"), Effect.andThen(Console.error("Still waiting for OwnMCP."), Effect.never));

const reached = Effect.raceFirst(reach(endpoint, commandWindow), saysItStillWaits).pipe(Effect.catchTag("DesktopAppNotRunning", () => Effect.fail(notRunning)));

const calling =
  <E, R>(reached: Effect.Effect<{ readonly duplex: Duplex }, E, R>) =>
  <Rpcs extends Declared>(group: RpcGroup.RpcGroup<Rpcs>) =>
  (...[name, input]: Parameters<Caller>) =>
  Effect.scoped(
    Effect.gen(function* () {
      const { duplex } = yield* Effect.acquireRelease(reached, ({ duplex }) => Effect.sync(duplex.destroy));
      const call = yield* callerOver(duplex, group, "command");
      return yield* call(name, input);
    }),
  );

export const callEngine = calling(reached);

export const callAt = <E, R>(target: Effect.Effect<Endpoint, E, R>, absent: E) =>
  calling(target.pipe(Effect.flatMap(dial), Effect.catchTag("EndpointAbsent", () => Effect.fail(absent)), Effect.map((duplex) => ({ duplex }))));

const isConnectRequest = Schema.is(AccountConnectRequest);

const isConnectState = Schema.is(AccountConnectState);

export const pastOpening =
  <E, R>(call: Call<E, R>): Call<E, R> =>
  (name, input, controls, command) =>
    Effect.flatMap(call(name, input, controls, command), (reply) => {
      const starts = name === "account connect" && isConnectRequest(input) && (input.form ?? "start") === "start";
      if (!starts || !isConnectState(reply) || reply.state !== "opening") return Effect.succeed(reply);
      return call(name, { form: "follow", attempt: reply.attempt, state: "opening" } satisfies AccountConnectRequest, {}, command);
    });
