import { describe, expect, test } from "bun:test";
import type { Principal } from "@ownmcp.dev/contracts/grant";
import { makePositions, type Reader, type Rights } from "./position.ts";

const secret = new Uint8Array(32).fill(7);

const assistant: Principal = { entry: "stdio", profile: "default" };

const reader: Reader = { surface: "mcp", principal: assistant, integration: "site", account: "a" };

const rights: Rights = { installation: "one", grant: 4, kinds: ["conversation", "message"], accepted: [{ digest: "d1", entity: "message" }, { digest: "d2", entity: "conversation" }] };

const place = { generation: 1_700_000_000_123, sequence: 42 };

const last = { id: "m\u{1F600}\n1", kind: "message" };

const at = (changed: { readonly secret?: Uint8Array; readonly reader?: Partial<Reader>; readonly rights?: Partial<Rights> } = {}) => makePositions(changed.secret ?? secret, { ...reader, ...changed.reader }, { ...rights, ...changed.rights });

const bothIn = ({ position, continuation }: ReturnType<typeof at>, opens: ReturnType<typeof at>) => ({ position: opens.openPosition(position(place)), continuation: opens.openContinuation(continuation(place, last)) });

test("a position and a continuation give back the place they were made for", () => {
  expect(bothIn(at(), at())).toEqual({ position: { ...place, current: true }, continuation: { ...place, current: true, after: last } });
});

test.each([
  ["the first number of a log", { generation: 1, sequence: 0 }],
  ["the largest number the store counts to", { generation: 2 ** 48 - 1, sequence: 2 ** 48 - 1 }],
] as const)("a position holds %s", (_, edge) => {
  expect(at().openPosition(at().position(edge))).toEqual({ ...edge, current: true });
});

describe("a text that OwnMCP did not give to this reader opens nothing", () => {
  test.each([
    ["another assistant", { reader: { principal: { entry: "stdio", profile: "work" } } }],
    ["an assistant on the private network", { reader: { principal: { entry: "tailscale", issuer: "default", clientId: "default" } } }],
    ["the owner", { reader: { principal: { entry: "owner" } } }],
    ["the other surface", { reader: { surface: "cli" } }],
    ["another account", { reader: { account: "b" } }],
    ["another integration", { reader: { integration: "other" } }],
    ["another device", { secret: new Uint8Array(32).fill(8) }],
  ] as const)("%s", (_, changed) => {
    expect(bothIn(at(changed), at())).toEqual({ position: undefined, continuation: undefined });
  });

  test("a client with the issuer and the id of another client in another order", () => {
    const clientOf = (issuer: string, clientId: string) => at({ reader: { principal: { entry: "tailscale", issuer, clientId } } });
    expect(bothIn(clientOf("ab", "c"), clientOf("a", "bc"))).toEqual({ position: undefined, continuation: undefined });
  });

  test("a changed bit at each place", () => {
    const [position, continuation] = [at().position(place), at().continuation(place, last)];
    const changedAt = (text: string, bit: number) => {
      const bytes = Buffer.from(text, "base64url");
      bytes.writeUInt8(bytes.readUInt8(bit >> 3) ^ (1 << (bit & 7)), bit >> 3);
      return bytes.toString("base64url");
    };
    const opened = [
      ...Array.from({ length: Buffer.from(position, "base64url").length * 8 }, (_, bit) => at().openPosition(changedAt(position, bit))),
      ...Array.from({ length: Buffer.from(continuation, "base64url").length * 8 }, (_, bit) => at().openContinuation(changedAt(continuation, bit))),
    ];
    expect(opened.filter((found) => found !== undefined)).toEqual([]);
  });

  const texts: ReadonlyArray<readonly [string, () => string]> = [
    ["an empty text", () => ""],
    ["a short text", () => "AQ"],
    ["a cut position", () => at().position(place).slice(0, -1)],
    ["a longer position", () => `${at().position(place)}A`],
    ["a position with padding", () => `${at().position(place)}=`],
    ["a position in another alphabet", () => Buffer.from(at().position({ generation: 2 ** 48 - 1, sequence: 2 ** 48 - 1 }), "base64url").toString("base64")],
    ["a position with a line break", () => `${at().position(place)}\n`],
    ["a number", () => "42"],
  ];

  test.each(texts)("%s", (_, textOf) => {
    expect({ position: at().openPosition(textOf()), continuation: at().openContinuation(textOf()) }).toEqual({ position: undefined, continuation: undefined });
  });

  test("a continuation as a position and a position as a continuation", () => {
    expect({ position: at().openPosition(at().continuation(place, last)), continuation: at().openContinuation(at().position(place)) }).toEqual({ position: undefined, continuation: undefined });
  });
});

describe("a place from before a change of the rights opens as no longer current", () => {
  test.each([
    ["another number of the grant", { grant: 5 }],
    ["another installation", { installation: "two" }],
    ["one kind fewer", { kinds: ["conversation"] }],
    ["one kind more", { kinds: ["conversation", "message", "note"] }],
    ["one stored answer fewer", { accepted: [{ digest: "d1", entity: "message" }] }],
    ["another entity for a stored answer", { accepted: [{ digest: "d1", entity: "conversation" }, { digest: "d2", entity: "conversation" }] }],
    ["another answer for the same entity", { accepted: [{ digest: "d3", entity: "message" }, { digest: "d2", entity: "conversation" }] }],
  ] as const)("%s", (_, changed) => {
    expect(bothIn(at(), at({ rights: changed }))).toEqual({ position: { ...place, current: false }, continuation: { ...place, current: false, after: last } });
  });

  test("the order of the kinds and of the stored answers is no change", () => {
    expect(at({ rights: { kinds: rights.kinds.toReversed(), accepted: rights.accepted.toReversed() } }).openPosition(at().position(place))).toEqual({ ...place, current: true });
  });
});

test("a position has the same short length for any number, any count of kinds and any names", () => {
  const many = Array.from({ length: 500 }, (_, index) => `kind-${index}`);
  const wide = at({ reader: { account: "a".repeat(500) }, rights: { kinds: many, accepted: many.map((entity) => ({ digest: "d".repeat(64), entity })) } });
  const lengths = [at().position({ generation: 1, sequence: 0 }), wide.position({ generation: 2 ** 48 - 1, sequence: 2 ** 48 - 1 })].map((text) => text.length);
  expect(lengths).toEqual([60, 60]);
});

test("a position tells no number, no kind and no name of the reader", () => {
  const { position, continuation } = at({ reader: { account: "secret-account" }, rights: { kinds: ["secret-kind"] } });
  const texts = [position(place), continuation(place, last)].map((text) => Buffer.from(text, "base64url").toString("latin1"));
  expect(texts.filter((text) => text.includes("secret"))).toEqual([]);
});
