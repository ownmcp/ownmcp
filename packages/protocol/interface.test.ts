import { describe, expect, test } from "bun:test";
import { Effect, Result } from "effect";
import { fencePreface, maxPrefaceBytes, newFenceToken, preface, readPreface } from "./interface.ts";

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
  const { route, profile, installation, fence } = outcome.success;
  return { route, profile, ...(installation === undefined ? {} : { installation }), ...(fence === undefined ? {} : { fence }), rest: await new Response(outcome.success.readable).text() };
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

  test("binds the profile, the installation and the fence token of an MCP preface of the longest admitted length", async () => {
    const profile = `w${"0".repeat(30)}k`;
    const installation = "abcdefghijklmnopqrstuvwxyz";
    const fence = newFenceToken();
    const longest = preface("mcp", profile, installation, fence);
    expect({ bytes: longest.length, routed: await routed([longest, frame]) }).toEqual({
      bytes: maxPrefaceBytes,
      routed: { route: "mcp", profile, installation, fence, rest: new TextDecoder().decode(frame) },
    });
  });

  test("binds an installation without a profile", async () => {
    expect(await routed([preface("mcp", undefined, "a2345a2345a2345a2345a2345a"), frame])).toEqual({ route: "mcp", profile: undefined, installation: "a2345a2345a2345a2345a2345a", rest: new TextDecoder().decode(frame) });
  });

  test("binds a fence token without a profile and an installation", async () => {
    const fence = newFenceToken();
    expect(await routed([preface("mcp", undefined, undefined, fence), frame])).toEqual({ route: "mcp", profile: undefined, fence, rest: new TextDecoder().decode(frame) });
  });

  test("names the fence route with its token and keeps the first frame for it", async () => {
    const fence = newFenceToken();
    expect(await routed([new Uint8Array([...fencePreface(fence), ...frame])])).toEqual({ route: "fence", profile: undefined, fence, rest: new TextDecoder().decode(frame) });
  });

  test("gives a new token of 128 bits at each call", () => {
    const tokens = Array.from({ length: 100 }, newFenceToken);
    expect({ different: new Set(tokens).size, hexadecimal: tokens.every((token) => /^[0-9a-f]{32}$/u.test(token)) }).toEqual({ different: 100, hexadecimal: true });
  });

  test.each([
    ["a fence route without a token", [encoder.encode("ownmcp fence\n")], "the preface names no route"],
    ["a fence route with a token of 31 digits", [encoder.encode(`ownmcp fence ${"a".repeat(31)}\n`)], "the preface names no route"],
    ["a fence route with a second word", [encoder.encode(`ownmcp fence ${"a".repeat(32)} work\n`)], "the preface names no route"],
    ["a fence token with a capital", [encoder.encode(`ownmcp mcp fence=${"A".repeat(32)}\n`)], "the preface names no route"],
    ["a fence token on the RPC route", [encoder.encode(`ownmcp rpc fence=${"a".repeat(32)}\n`)], "the preface names no route"],
    ["a fence token before the installation", [encoder.encode(`ownmcp mcp fence=${"a".repeat(32)} installation=${"a".repeat(26)}\n`)], "the preface names no route"],
    ["an installation on the RPC route", [encoder.encode(`ownmcp rpc installation=${"a".repeat(26)}\n`)], "the preface names no route"],
    ["an installation of 25 letters", [encoder.encode(`ownmcp mcp work installation=${"a".repeat(25)}\n`)], "the preface names no route"],
    ["an installation with a digit outside base32", [encoder.encode(`ownmcp mcp work installation=${"a".repeat(25)}1\n`)], "the preface names no route"],
    ["an installation before the profile", [encoder.encode(`ownmcp mcp installation=${"a".repeat(26)} work\n`)], "the preface names no route"],
    ["a line that names no route", [encoder.encode("ownmcp http\n")], "the preface names no route"],
    ["an MCP frame with no preface", [frame], "the preface names no route"],
    ["a connection that ends inside its preface", [preface("rpc").subarray(0, 5)], "the connection ended before its preface ended"],
    ["a run of bytes without a line feed", [new Uint8Array(maxPrefaceBytes).fill(0x61), encoder.encode("\n")], "the preface is longer than 123 bytes"],
    ["a preface that ends with CRLF", [new Uint8Array([0x6f, 0x77, 0x6e, 0x6d, 0x63, 0x70, 0x20, 0x6d, 0x63, 0x70, 0x0d, 0x0a])], "the preface names no route"],
    ["an empty line", [new Uint8Array([0x0a])], "the preface names no route"],
    ["bytes that are not UTF-8", [new Uint8Array([0x6f, 0x77, 0x6e, 0x6d, 0x63, 0x70, 0x20, 0xff, 0xfe, 0x0a])], "the preface names no route"],
    ["a line of 124 bytes", [encoder.encode(`ownmcp mcp ${"a".repeat(32)} installation=${"a".repeat(26)} fence=${"a".repeat(33)}\n`)], "the preface is longer than 123 bytes"],
    ["a profile on the RPC route", [encoder.encode("ownmcp rpc default\n")], "the preface names no route"],
    ["a profile outside the grammar", [encoder.encode("ownmcp mcp Claude\n")], "the preface names no route"],
    ["a profile that ends in a hyphen", [encoder.encode("ownmcp mcp work-\n")], "the preface names no route"],
    ["an empty profile", [encoder.encode("ownmcp mcp \n")], "the preface names no route"],
    ["a second profile", [encoder.encode("ownmcp mcp work home\n")], "the preface names no route"],
  ])("refuses %s", async (_, chunks, reason) => {
    expect(await routed(chunks)).toEqual({ refused: reason });
  });
});
