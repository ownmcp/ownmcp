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
  const { route, profile, installation } = outcome.success;
  return { route, profile, ...(installation === undefined ? {} : { installation }), rest: await new Response(outcome.success.readable).text() };
};

const frame = encoder.encode('{"jsonrpc":"2.0","id":1,"method":"server/discover"}\n');

describe("the route preface", () => {
  test("names the route of a preface split across two reads and keeps the next read for the route", async () => {
    const bytes = preface("mcp");
    expect(await routed([bytes.subarray(0, 4), bytes.subarray(4), frame])).toEqual({ route: "mcp", profile: undefined, rest: new TextDecoder().decode(frame) });
  });

  test("keeps the bytes that arrive in the same read as the preface's last byte for the route", async () => {
    expect(await routed([new Uint8Array([...preface("rpc"), ...frame])])).toEqual({ route: "rpc", profile: undefined, rest: new TextDecoder().decode(frame) });
  });

  test("binds the profile of an MCP preface of the longest admitted length", async () => {
    const profile = `w${"0".repeat(30)}k`;
    expect(await routed([preface("mcp", profile), frame])).toEqual({ route: "mcp", profile, rest: new TextDecoder().decode(frame) });
  });

  test("binds the profile and the installation of an MCP preface of the longest admitted length", async () => {
    const profile = `w${"0".repeat(30)}k`;
    const installation = "abcdefghijklmnopqrstuvwxyz";
    expect({ bytes: preface("mcp", profile, installation).length, routed: await routed([preface("mcp", profile, installation), frame]) }).toEqual({
      bytes: maxPrefaceBytes,
      routed: { route: "mcp", profile, installation, rest: new TextDecoder().decode(frame) },
    });
  });

  test("binds an installation without a profile", async () => {
    expect(await routed([preface("mcp", undefined, "a2345a2345a2345a2345a2345a"), frame])).toEqual({ route: "mcp", profile: undefined, installation: "a2345a2345a2345a2345a2345a", rest: new TextDecoder().decode(frame) });
  });

  test.each([
    ["an installation on the RPC route", [encoder.encode(`ownmcp rpc installation=${"a".repeat(26)}\n`)], "the preface names no route"],
    ["an installation of 25 letters", [encoder.encode(`ownmcp mcp work installation=${"a".repeat(25)}\n`)], "the preface names no route"],
    ["an installation with a digit outside base32", [encoder.encode(`ownmcp mcp work installation=${"a".repeat(25)}1\n`)], "the preface names no route"],
    ["an installation before the profile", [encoder.encode(`ownmcp mcp installation=${"a".repeat(26)} work\n`)], "the preface names no route"],
    ["a line that names no route", [encoder.encode("ownmcp http\n")], "the preface names no route"],
    ["an MCP frame with no preface", [frame], "the preface names no route"],
    ["a connection that ends inside its preface", [preface("rpc").subarray(0, 5)], "the connection ended before its preface ended"],
    ["a run of bytes without a line feed", [new Uint8Array(maxPrefaceBytes).fill(0x61), encoder.encode("\n")], "the preface is longer than 84 bytes"],
    ["a preface that ends with CRLF", [new Uint8Array([0x6f, 0x77, 0x6e, 0x6d, 0x63, 0x70, 0x20, 0x6d, 0x63, 0x70, 0x0d, 0x0a])], "the preface names no route"],
    ["an empty line", [new Uint8Array([0x0a])], "the preface names no route"],
    ["bytes that are not UTF-8", [new Uint8Array([0x6f, 0x77, 0x6e, 0x6d, 0x63, 0x70, 0x20, 0xff, 0xfe, 0x0a])], "the preface names no route"],
    ["a line of 85 bytes", [encoder.encode(`ownmcp mcp ${"a".repeat(32)} installation=${"a".repeat(27)}\n`)], "the preface is longer than 84 bytes"],
    ["a profile on the RPC route", [encoder.encode("ownmcp rpc default\n")], "the preface names no route"],
    ["a profile outside the grammar", [encoder.encode("ownmcp mcp Claude\n")], "the preface names no route"],
    ["a profile that ends in a hyphen", [encoder.encode("ownmcp mcp work-\n")], "the preface names no route"],
    ["an empty profile", [encoder.encode("ownmcp mcp \n")], "the preface names no route"],
    ["a second profile", [encoder.encode("ownmcp mcp work home\n")], "the preface names no route"],
  ])("refuses %s", async (_, chunks, reason) => {
    expect(await routed(chunks)).toEqual({ refused: reason });
  });
});
