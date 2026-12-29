import { createHash } from "node:crypto";
import { gunzipSync } from "node:zlib";
import { Result, Schema } from "effect";
import type { Placement, WasmMember } from "./lock.ts";
import { type Member, readTar, type TarRefusal } from "./tar.ts";

const longestTar = 256 * 1024 * 1024;

export type ArchiveRefusal = TarRefusal | "length" | "digest" | "compression" | "bundled package" | "package.json" | "package name" | "package version";

export type Fingerprint = Pick<Placement, "path" | "files" | "wasm"> & { readonly archive: string };

const digestOf = (bytes: Uint8Array) => `sha512:${createHash("sha512").update(bytes).digest("hex")}`;

const expanded = (bytes: Uint8Array): Result.Result<Uint8Array, ArchiveRefusal> => Result.try({ try: () => gunzipSync(bytes, { maxOutputLength: longestTar }), catch: () => "compression" as const });

const decodeManifest = Schema.decodeUnknownResult(Schema.fromJsonString(Schema.Struct({ name: Schema.String, version: Schema.String })));

const packageRefusal = (members: readonly Member[], { name, version }: Pick<Placement, "name" | "version">): ArchiveRefusal | undefined => {
  if (members.some(({ path }) => path.toLowerCase().split("/").includes("node_modules"))) return "bundled package";
  const file = members.find(({ path, type }) => path === "package.json" && type === "file");
  const manifest = decodeManifest(new TextDecoder().decode(file?.bytes));
  if (Result.isFailure(manifest)) return "package.json";
  if (manifest.success.name !== name) return "package name";
  return manifest.success.version === version || manifest.success.version === `v${version}` ? undefined : "package version";
};

export const openArchive = (placement: Pick<Placement, "name" | "version" | "archive">, bytes: Uint8Array): Result.Result<readonly Member[], ArchiveRefusal> => {
  if (bytes.length !== placement.archive.size) return Result.fail("length");
  if (digestOf(bytes) !== placement.archive.digest) return Result.fail("digest");
  return Result.flatMap(Result.flatMap(expanded(bytes), readTar), (members) => {
    const refusal = packageRefusal(members, placement);
    return refusal === undefined ? Result.succeed(members) : Result.fail(refusal);
  });
};

export const contentsOf = (members: readonly Member[]): Pick<Placement, "files" | "wasm"> => {
  const files = members.filter(({ type }) => type === "file");
  const wasm = files
    .filter(({ path }) => path.endsWith(".wasm"))
    .map(({ path, bytes }): WasmMember => ({ member: path, mediaType: "application/wasm", size: bytes.length, digest: digestOf(bytes) }))
    .toSorted((left, right) => (left.member < right.member ? -1 : 1));
  return { files: files.length, wasm };
};

export const lockedMembers = (placement: Placement, bytes: Uint8Array): Result.Result<readonly Member[], ArchiveRefusal | "contents"> =>
  Result.flatMap(openArchive(placement, bytes), (members) => (Bun.deepEquals(contentsOf(members), { files: placement.files, wasm: placement.wasm }) ? Result.succeed(members) : Result.fail("contents")));

export const lockedFingerprint = ({ path, archive, files, wasm }: Placement): Fingerprint => ({ path, archive: archive.digest, files, wasm });

export const fingerprintOf = (placement: Placement, bytes: Uint8Array): Result.Result<Fingerprint, ArchiveRefusal> => Result.map(openArchive(placement, bytes), (members) => lockedFingerprint({ ...placement, ...contentsOf(members) }));
