import { afterEach, describe, expect, test } from "bun:test";
import { makeCatalog } from "@ownmcp.dev/core/catalog";
import { type HttpLayer, openHttp, withoutStore } from "@ownmcp.dev/front/server";
import { Effect, Exit, Option, Schema, Scope } from "effect";
import { McpServer } from "effect/ai";
import { HttpEffect, HttpServerRequest } from "effect/http";
import { maxBodyBytes, readBody } from "../../src/tailscale-route/checks.ts";
import { closeRoutes, headersOf, message, onEnd, toolOf } from "./harness.ts";

afterEach(closeRoutes);

const layers: Readonly<Record<string, HttpLayer>> = { layerHttp: McpServer.layerHttp, layerHttpRequestScoped: McpServer.layerHttpRequestScoped };

const framed = async (layer: HttpLayer | undefined) => {
  const calls: string[] = [];
  const catalog = await Effect.runPromise(makeCatalog({ tools: [toolOf("put", Schema.Struct({ value: Schema.String }))] }));
  const front = { identity: { name: "ownmcp-fixture", version: "1.0.0" }, catalog, dispatcher: { dispatch: ({ tool }: { readonly tool: string }) => Effect.sync(() => (calls.push(tool), { value: { tool } })) } };
  const scope = Scope.makeUnsafe();
  onEnd(() => Effect.runPromise(Scope.close(scope, Exit.void)));
  const face = await Effect.runPromise(Scope.provide(openHttp(front, [], layer), scope));
  const handler = HttpEffect.toWebHandler(
    Effect.gen(function* () {
      const refusal = yield* readBody(yield* HttpServerRequest.HttpServerRequest, "5 seconds");
      return withoutStore(Option.isSome(refusal) ? refusal.value : yield* face);
    }),
  );
  const params = (value: string) => ({ name: "put", arguments: { value } });
  const textOf = (value: string) => JSON.stringify(message(5, "tools/call", params(value)));
  const put = async (bytes: number, start = "") => {
    const text = textOf(start + "x".repeat(bytes - Buffer.byteLength(textOf(start))));
    const before = calls.length;
    const response = await handler(new Request("http://fixture.local/mcp", { method: "POST", headers: headersOf("tools/call", params("")), body: text }));
    const answer = await response.text();
    return { bytes: Buffer.byteLength(text), characters: text.length, status: response.status, store: response.headers.get("cache-control"), error: response.status === 200 || answer === "" ? undefined : JSON.parse(answer), calls: calls.length - before };
  };
  return put;
};

describe.each(Object.entries(layers))("the frame of the route before %s", (_, layer) => {
  const refused = { status: 413, store: "no-store", calls: 0, error: { jsonrpc: "2.0", id: null, error: { code: -32600, message: expect.stringContaining("1048576"), data: { limit: 1_048_576 } } } };

  test("passes a body of exactly 1 MiB and refuses one byte more, counted in bytes and not in characters", async () => {
    const put = await framed(layer);
    expect(maxBodyBytes).toBe(1_048_576);
    expect(await put(maxBodyBytes)).toEqual({ bytes: 1_048_576, characters: 1_048_576, status: 200, store: "no-store", error: undefined, calls: 1 });
    expect(await put(maxBodyBytes + 1)).toEqual({ bytes: 1_048_577, characters: 1_048_577, ...refused });
    expect(await put(maxBodyBytes + 1, "é")).toEqual({ bytes: 1_048_577, characters: 1_048_576, ...refused });
  });
});
