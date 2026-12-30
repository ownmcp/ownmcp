import { describe, expect, test } from "bun:test";
import { Result } from "effect";
import { decodeLock, digestOfIntegrity } from "./lock.ts";

const hex = "ab".repeat(64);
const integrity = `sha512-${Buffer.from(hex, "hex").toString("base64")}`;
const [encoded = ""] = integrity.split("-").slice(1);

const placement = {
  path: "node_modules/@types/thrift/node_modules/undici-types",
  name: "undici-types",
  version: "8.9.0",
  address: "https://registry.npmjs.org/undici-types/-/undici-types-8.9.0.tgz",
  archive: { mediaType: "application/gzip", size: 10, digest: `sha512:${hex}` },
  files: 2,
  wasm: [{ member: "a.wasm", mediaType: "application/wasm", size: 8, digest: `sha512:${"cd".repeat(64)}` }],
  targets: ["linux-x86_64"],
};
const [wasm] = placement.wasm;
const mapping = { id: "line", version: "1.0.0", repository: "ownmcp-integrations/line", commit: "a".repeat(40), member: "mappings/line.mjs", sha256: "b".repeat(64), library: true, placements: [placement] };
const { library: _, ...withoutTheWord } = mapping;
const isLock = (mappings: readonly unknown[], extra: object = {}) => Result.isSuccess(decodeLock(JSON.stringify({ format: "ownmcp-bridge-lock@1", counting: "regular files of the archive", mappings, ...extra })));
const admits = (change: object) => isLock([{ ...mapping, placements: [{ ...placement, ...change }] }]);

describe("a bridge lock", () => {
  test("is read as written", () => {
    expect(isLock([mapping])).toBe(true);
  });

  test("has placements exactly for a bridge with a library", () => {
    const pairs = [{ ...mapping, library: false, placements: [] }, { ...mapping, library: false }, { ...mapping, placements: [] }, withoutTheWord, { ...withoutTheWord, placements: [] }];
    expect(pairs.map((each) => isLock([each]))).toEqual([true, false, false, false, false]);
  });

  test("is refused with a digest of another form", () => {
    const digests = [`sha512:${hex.toUpperCase()}`, `sha256:${hex.slice(0, 64)}`, `sha512:${hex.slice(2)}`, integrity];
    expect(digests.map((digest) => admits({ archive: { ...placement.archive, digest } }))).toEqual([false, false, false, false]);
  });

  test("is refused with an address outside the package in the public registry", () => {
    const addresses = [
      "http://registry.npmjs.org/undici-types/-/undici-types-8.9.0.tgz",
      "https://registry.example.org/undici-types/-/undici-types-8.9.0.tgz",
      "https://registry.npmjs.org/ws/-/ws-8.9.0.tgz",
      "https://registry.npmjs.org/undici-types/-/../../ws/-/ws-8.9.0.tgz",
      "https://registry.npmjs.org/undici-types/-/undici-types-8.9.0.tgz?token=1",
    ];
    expect(addresses.map((address) => admits({ address }))).toEqual(addresses.map(() => false));
  });

  test("is refused with a path of another package or outside node_modules", () => {
    const paths = ["node_modules/ws", "undici-types", "node_modules/../node_modules/undici-types", "/node_modules/undici-types", "node_modules/lib/undici-types"];
    expect(paths.map((path) => admits({ path }))).toEqual(paths.map(() => false));
  });

  test("is refused with an unknown field, a repeated bridge, path, target or WASM member", () => {
    expect({
      field: isLock([mapping], { packages: [] }),
      bridge: isLock([mapping, mapping]),
      path: isLock([{ ...mapping, placements: [placement, placement] }]),
      target: admits({ targets: ["linux-x86_64", "linux-x86_64"] }),
      wasm: admits({ wasm: [wasm, wasm] }),
    }).toEqual({ field: false, bridge: false, path: false, target: false, wasm: false });
  });
});

test("an npm integrity gives its digest once and in one spelling", () => {
  const last = encoded.replace(/.==$/u, (end) => `${String.fromCharCode(end.charCodeAt(0) + 1)}==`);
  expect(Buffer.from(last, "base64").toString("hex")).toBe(hex);
  expect(Result.getOrUndefined(digestOfIntegrity(integrity))).toBe(`sha512:${hex}`);
  const others = [`${integrity} ${integrity}`, `sha512-${encoded.slice(0, -2)}`, `sha512-${last}`, `sha512-${hex.toUpperCase()}`, `sha256-${encoded}`, `${integrity}?a`, `SHA512-${encoded}`, ""];
  expect(others.map((other) => Result.isFailure(digestOfIntegrity(other)))).toEqual(others.map(() => true));
});
