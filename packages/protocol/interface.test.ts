import { describe, expect, test } from "bun:test";
import { Effect, Result } from "effect";
import { maxPrefaceBytes, preface, readPreface } from "./interface.ts";

const encoder = new TextEncoder();

const chunked = (chunks: readonly Uint8Array[]) =>
  new ReadableStream<Uint8Array>({
    start: (controller) => {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
  });

const routed = async (chunks: readonly Uint8Array[]) => {
  const outcome = await Effect.runPromise(Effect.result(readPreface(chunked(chunks))));
  if (Result.isFailure(outcome)) return { refused: outcome.failure.reason };
  return { route: outcome.success.route, rest: await new Response(outcome.success.readable).text() };
};

const frame = encoder.encode('{"jsonrpc":"2.0","id":1,"method":"server/discover"}\n');

describe("the route preface", () => {
  test("names the route of a preface split across two reads and keeps the next read for the route", async () => {
    const bytes = preface("mcp");
    expect(await routed([bytes.subarray(0, 4), bytes.subarray(4), frame])).toEqual({ route: "mcp", rest: new TextDecoder().decode(frame) });
  });

  test("keeps the bytes that arrive in the same read as the preface's last byte for the route", async () => {
    expect(await routed([new Uint8Array([...preface("rpc"), ...frame])])).toEqual({ route: "rpc", rest: new TextDecoder().decode(frame) });
  });

  test.each([
    ["a line that names no route", [encoder.encode("ownmcp http\n")], "the preface names no route"],
    ["an MCP frame with no preface", [frame], "the preface is longer than 16 bytes"],
    ["a connection that ends inside its preface", [preface("rpc").subarray(0, 5)], "the connection ended before its preface ended"],
    ["a run of bytes without a line feed", [new Uint8Array(maxPrefaceBytes).fill(0x61), encoder.encode("\n")], "the preface is longer than 16 bytes"],
    ["a preface that ends with CRLF", [new Uint8Array([0x6f, 0x77, 0x6e, 0x6d, 0x63, 0x70, 0x20, 0x6d, 0x63, 0x70, 0x0d, 0x0a])], "the preface names no route"],
    ["an empty line", [new Uint8Array([0x0a])], "the preface names no route"],
    ["bytes that are not UTF-8", [new Uint8Array([0x6f, 0x77, 0x6e, 0x6d, 0x63, 0x70, 0x20, 0xff, 0xfe, 0x0a])], "the preface names no route"],
    ["a line of 17 bytes", [new Uint8Array([0x6f, 0x77, 0x6e, 0x6d, 0x63, 0x70, 0x20, 0x72, 0x70, 0x63, 0x20, 0x31, 0x32, 0x33, 0x34, 0x35, 0x0a])], "the preface is longer than 16 bytes"],
  ])("refuses %s", async (_, chunks, reason) => {
    expect(await routed(chunks)).toEqual({ refused: reason });
  });
});
