import { describe, expect, test } from "bun:test";
import { Effect, Redacted, Result } from "effect";
import { companionPreface, fencePreface, maxPrefaceBytes, newFenceToken, preface, readPreface, type Route } from "./interface.ts";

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
  const rest = await new Response(outcome.success.readable).text();
  if (outcome.success.route === "companion") return { route: outcome.success.route, origin: outcome.success.origin, rest };
  const { route, profile, installation, fence, key } = outcome.success;
  return { route, profile, ...(installation === undefined ? {} : { installation }), ...(fence === undefined ? {} : { fence }), ...(key === undefined ? {} : { key: Redacted.value(key) }), rest };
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

  test("binds the longest profile of an MCP preface", async () => {
    const profile = `w${"0".repeat(30)}k`;
    expect(await routed([preface("mcp", profile), frame])).toEqual({ route: "mcp", profile, rest: new TextDecoder().decode(frame) });
  });

  test("binds the longest profile, the installation and the fence token of an MCP preface", async () => {
    const profile = `w${"0".repeat(30)}k`;
    const installation = "abcdefghijklmnopqrstuvwxyz";
    const fence = newFenceToken();
    expect(await routed([preface("mcp", profile, installation, fence), frame])).toEqual({ route: "mcp", profile, installation, fence, rest: new TextDecoder().decode(frame) });
  });

  test("binds the longest profile and the installation of an MCP preface", async () => {
    const profile = `w${"0".repeat(30)}k`;
    const installation = "abcdefghijklmnopqrstuvwxyz";
    expect(await routed([preface("mcp", profile, installation), frame])).toEqual({ route: "mcp", profile, installation, rest: new TextDecoder().decode(frame) });
  });

  test("binds an installation without a profile", async () => {
    expect(await routed([preface("mcp", undefined, "a2345a2345a2345a2345a2345a"), frame])).toEqual({ route: "mcp", profile: undefined, installation: "a2345a2345a2345a2345a2345a", rest: new TextDecoder().decode(frame) });
  });

  test("binds the key of the app, which no print of the preface shows", async () => {
    const line = encoder.encode(`ownmcp rpc key=${"c4".repeat(32)}\n`);
    const printed = Bun.inspect(await Effect.runPromise(readPreface(chunked([line]))), { depth: 9 });
    expect({ routed: await routed([line, frame]), printed: printed.includes("c4c4") }).toEqual({ routed: { route: "rpc", profile: undefined, key: "c4".repeat(32), rest: new TextDecoder().decode(frame) }, printed: false });
  });

  test("binds the origin of a browser extension and keeps every byte after it for the route", async () => {
    const origin = `chrome-extension://${"abcdefghijklmnop".repeat(2)}/`;
    expect(await routed([new Uint8Array([...companionPreface(origin), 2, 0, 0, 0, 0x7b, 0x7d])])).toEqual({ route: "companion", origin, rest: "\u0002\0\0\0{}" });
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

  const installation = "a".repeat(26);

  const fence = "0123456789abcdef".repeat(2);

  type Named = { readonly route: Exclude<Route, "companion">; readonly profile: string | undefined; readonly installation?: string; readonly fence?: string };

  test.each<readonly [string, string, Named]>([
    ["alone", "mcp later=1", { route: "mcp", profile: undefined }],
    ["on the RPC route", "rpc later=1", { route: "rpc", profile: undefined }],
    ["after the profile", "mcp work later=1", { route: "mcp", profile: "work" }],
    ["before the installation", `mcp work later=1 installation=${installation}`, { route: "mcp", profile: "work", installation }],
    ["after the installation", `mcp work installation=${installation} later=1`, { route: "mcp", profile: "work", installation }],
    ["before the fence token", `mcp work later=1 fence=${fence}`, { route: "mcp", profile: "work", fence }],
    ["between the fence token and the installation", `mcp work fence=${fence} later=1 installation=${installation}`, { route: "mcp", profile: "work", installation, fence }],
    ["with a hyphen in its name and signs in its value", "mcp much-later=~!=/+", { route: "mcp", profile: undefined }],
    ["twice", "rpc later=1 later=2", { route: "rpc", profile: undefined }],
    ["whose name begins like a known one", "mcp installation-source=1", { route: "mcp", profile: undefined }],
    ["whose name begins like the fence", "mcp fence-kind=1", { route: "mcp", profile: undefined }],
    ["that fills the longest line", `rpc later=${"a".repeat(maxPrefaceBytes - "ownmcp rpc later=\n".length)}`, { route: "rpc", profile: undefined }],
  ])("passes over a named word of a later version %s", async (_, words, named) => {
    expect(await routed([encoder.encode(`ownmcp ${words}\n`), frame])).toEqual({ ...named, rest: new TextDecoder().decode(frame) });
  });

  test.each([
    ["a fence route without a token", [encoder.encode("ownmcp fence\n")], "the preface names no route"],
    ["a fence route with a token of 31 digits", [encoder.encode(`ownmcp fence ${"a".repeat(31)}\n`)], "the preface names no route"],
    ["a fence route with a second word", [encoder.encode(`ownmcp fence ${"a".repeat(32)} work\n`)], "the preface names no route"],
    ["a fence token with a capital", [encoder.encode(`ownmcp mcp fence=${"A".repeat(32)}\n`)], "the preface names no route"],
    ["a fence token on the RPC route", [encoder.encode(`ownmcp rpc fence=${"a".repeat(32)}\n`)], "the preface names no route"],
    ["a fence token of 31 digits before a later word", [encoder.encode(`ownmcp mcp fence=${"a".repeat(31)} later=1\n`)], "the preface names no route"],
    ["an empty fence token", [encoder.encode("ownmcp mcp fence=\n")], "the preface names no route"],
    ["two fence tokens", [encoder.encode(`ownmcp mcp fence=${"a".repeat(32)} fence=${"a".repeat(32)}\n`)], "the preface names no route"],
    ["an extension route without an origin", [encoder.encode("ownmcp companion\n")], "the preface names no route"],
    ["an extension route with two origins", [encoder.encode(`ownmcp companion chrome-extension://${"a".repeat(32)}/ chrome\n`)], "the preface names no route"],
    ["an extension route with a profile", [encoder.encode("ownmcp companion default\n")], "the preface names no route"],
    ["an extension route with an installation", [encoder.encode(`ownmcp companion installation=${"a".repeat(26)}\n`)], "the preface names no route"],
    ["an extension route with the key of the app", [encoder.encode(`ownmcp companion chrome-extension://${"a".repeat(32)}/ key=${"c4".repeat(32)}\n`)], "the preface names no route"],
    ["an origin of 31 letters", [companionPreface(`chrome-extension://${"a".repeat(31)}/`)], "the preface names no route"],
    ["an origin with a letter after p", [companionPreface(`chrome-extension://${"a".repeat(31)}q/`)], "the preface names no route"],
    ["an origin without its last slash", [companionPreface(`chrome-extension://${"a".repeat(32)}`)], "the preface names no route"],
    ["the origin of a web page", [companionPreface("https://example.org/")], "the preface names no route"],
    ["an origin on the RPC route", [encoder.encode(`ownmcp rpc chrome-extension://${"a".repeat(32)}/\n`)], "the preface names no route"],
    ["an installation on the RPC route", [encoder.encode(`ownmcp rpc installation=${"a".repeat(26)}\n`)], "the preface names no route"],
    ["an installation of 25 letters", [encoder.encode(`ownmcp mcp work installation=${"a".repeat(25)}\n`)], "the preface names no route"],
    ["an installation with a digit outside base32", [encoder.encode(`ownmcp mcp work installation=${"a".repeat(25)}1\n`)], "the preface names no route"],
    ["an installation before the profile", [encoder.encode(`ownmcp mcp installation=${"a".repeat(26)} work\n`)], "the preface names no route"],
    ["a line that names no route", [encoder.encode("ownmcp http\n")], "the preface names no route"],
    ["an MCP frame with no preface", [frame], "the preface names no route"],
    ["a connection that ends inside its preface", [preface("rpc").subarray(0, 5)], "the connection ended before its preface ended"],
    ["a run of bytes without a line feed", [new Uint8Array(maxPrefaceBytes).fill(0x61), encoder.encode("\n")], "the preface is longer than 512 bytes"],
    ["a preface that ends with CRLF", [new Uint8Array([0x6f, 0x77, 0x6e, 0x6d, 0x63, 0x70, 0x20, 0x6d, 0x63, 0x70, 0x0d, 0x0a])], "the preface names no route"],
    ["an empty line", [new Uint8Array([0x0a])], "the preface names no route"],
    ["bytes that are not UTF-8", [new Uint8Array([0x6f, 0x77, 0x6e, 0x6d, 0x63, 0x70, 0x20, 0xff, 0xfe, 0x0a])], "the preface names no route"],
    ["a line of 513 bytes", [encoder.encode(`ownmcp rpc later=${"a".repeat(maxPrefaceBytes - "ownmcp rpc later=".length)}\n`)], "the preface is longer than 512 bytes"],
    ["an installation of 27 letters", [encoder.encode(`ownmcp mcp work installation=${"a".repeat(27)}\n`)], "the preface names no route"],
    ["an installation of 25 letters before a later word", [encoder.encode(`ownmcp mcp work installation=${"a".repeat(25)} later=1\n`)], "the preface names no route"],
    ["two installations", [encoder.encode(`ownmcp mcp installation=${"a".repeat(26)} installation=${"a".repeat(26)}\n`)], "the preface names no route"],
    ["two keys", [encoder.encode("ownmcp rpc key=a key=b\n")], "the preface names no route"],
    ["an empty installation", [encoder.encode("ownmcp mcp installation=\n")], "the preface names no route"],
    ["an unknown word without a value", [encoder.encode("ownmcp rpc later=\n")], "the preface names no route"],
    ["an unknown word without a name", [encoder.encode("ownmcp rpc =1\n")], "the preface names no route"],
    ["an unknown name with a capital letter", [encoder.encode("ownmcp rpc Later=1\n")], "the preface names no route"],
    ["an unknown value with a control character", [encoder.encode("ownmcp rpc later=1\t\n")], "the preface names no route"],
    ["an unknown value outside ASCII", [encoder.encode("ownmcp rpc later=\u00e4\n")], "the preface names no route"],
    ["a profile after a later word", [encoder.encode("ownmcp mcp later=1 work\n")], "the preface names no route"],
    ["a later word followed by a space", [encoder.encode("ownmcp rpc later=1 \n")], "the preface names no route"],
    ["a profile on the RPC route", [encoder.encode("ownmcp rpc default\n")], "the preface names no route"],
    ["a profile outside the grammar", [encoder.encode("ownmcp mcp Claude\n")], "the preface names no route"],
    ["a profile that ends in a hyphen", [encoder.encode("ownmcp mcp work-\n")], "the preface names no route"],
    ["an empty profile", [encoder.encode("ownmcp mcp \n")], "the preface names no route"],
    ["a second profile", [encoder.encode("ownmcp mcp work home\n")], "the preface names no route"],
  ])("refuses %s", async (_, chunks, reason) => {
    expect(await routed(chunks)).toEqual({ refused: reason });
  });
});
