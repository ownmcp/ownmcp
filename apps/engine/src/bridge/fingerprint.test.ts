import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { Result } from "effect";
import { archiveOf, file, packageTar, packed, tarOf } from "../../test/bridge/archives.ts";
import { type ArchiveRefusal, contentsOf, openArchive } from "./fingerprint.ts";
import type { Archive } from "./lock.ts";

const wasm = new Uint8Array([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0]);
const tar = packageTar("ws", "1.2.2", { "index.js": "export{}", "lib/z.wasm": wasm, "lib/a.wasm": wasm });
const original = packed(tar);
const unreadable = new Uint8Array(64).fill(7);

const refusalOf = (bytes: Uint8Array, { archive = archiveOf(bytes), name = "ws", version = "1.2.2" }: { readonly archive?: Archive; readonly name?: string; readonly version?: string } = {}): ArchiveRefusal | undefined =>
  Result.match(openArchive({ name, version, archive }, bytes), { onSuccess: () => undefined, onFailure: (reason) => reason });

describe("an archive against its descriptor", () => {
  test("is refused before it is expanded when its length or its digest differs", () => {
    const archive = archiveOf(unreadable);
    expect({
      length: refusalOf(unreadable, { archive: { ...archive, size: archive.size + 1 } }),
      digest: refusalOf(unreadable, { archive: { ...archive, digest: archiveOf(original).digest } }),
      expanded: refusalOf(unreadable),
    }).toEqual({ length: "length", digest: "digest", expanded: "compression" });
  });

  test("is refused when it expands to more than 256 MiB", () => {
    const zeros = (length: number) => refusalOf(packed(new Uint8Array(length), 1));
    expect([zeros(256 * 1024 * 1024), zeros(256 * 1024 * 1024 + 1)]).toEqual(["package.json", "compression"]);
  }, 60_000);

  test("is refused when the same files are packed with another compression", () => {
    const repacked = packed(tar, 1);
    expect(refusalOf(original)).toBeUndefined();
    expect(refusalOf(repacked)).toBeUndefined();
    expect(refusalOf(repacked, { archive: { ...archiveOf(original), size: repacked.length } })).toBe("digest");
  });

  test("is refused at the placement of another package", () => {
    const other = packed(packageTar("tweetnacl", "1.0.3"));
    expect(refusalOf(original, { archive: archiveOf(other), name: "tweetnacl", version: "1.0.3" })).toBe("length");
    expect(refusalOf(original, { archive: { ...archiveOf(other), size: original.length }, name: "tweetnacl", version: "1.0.3" })).toBe("digest");
    expect(refusalOf(original, { name: "tweetnacl" })).toBe("package name");
  });

  test("may name its version with one lowercase v", () => {
    const versions = ["1.2.2", "v1.2.2", "V1.2.2", "vv1.2.2", "1.2.3"].map((version) => refusalOf(packed(packageTar("ws", version))));
    expect(versions).toEqual([undefined, undefined, "package version", "package version", "package version"]);
  });

  test("is refused when it carries another package or no package.json", () => {
    expect(refusalOf(packed(packageTar("ws", "1.2.2", { "node_modules/evil/index.js": "x" })))).toBe("bundled package");
    expect(refusalOf(packed(tarOf(file("package/index.js", "x"))))).toBe("package.json");
  });
});

test("the contents of an archive are its file count and each WASM member", () => {
  const digest = `sha512:${createHash("sha512").update(wasm).digest("hex")}`;
  const member = (name: string) => ({ member: name, mediaType: "application/wasm", size: 8, digest }) as const;
  expect(contentsOf(Result.getOrThrow(openArchive({ name: "ws", version: "1.2.2", archive: archiveOf(original) }, original)))).toEqual({ files: 4, wasm: [member("lib/a.wasm"), member("lib/z.wasm")] });
});
