import { actions, wholeWrite } from "@ownmcp.dev/actions/registry";
import { Effect } from "effect";
import { RpcClient, RpcServer } from "effect/rpc";

export const connected = Effect.gen(function* () {
  const onRequest = yield* wholeWrite(actions);
  const { client, write } = yield* RpcClient.makeNoSerialization(actions, { onFromClient: ({ message }): Effect.Effect<void> => server.write(0, message, { onRequest }) });
  const server = yield* RpcServer.makeNoSerialization(actions, { onFromServer: write });
  return client;
});

export type Client = Effect.Success<typeof connected>;
