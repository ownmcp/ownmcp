import { createHash } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import path from "node:path";
import { type Icu, libraryName, literalRanges, loadIcu, type Normalized, originalRange, pinned, type Range, type Versions } from "@ownmcp.dev/icu";
import { Context, Effect, Layer, Schema } from "effect";
import { type UnicodeChoice, unicodeChoiceOf } from "./selection.ts";

export interface UnicodeFiles {
  readonly library: string;
  readonly data: string;
}

export const installedUnicode = (executable = process.execPath, platform = process.platform): UnicodeFiles => {
  const paths = platform === "win32" ? path.win32 : path.posix;
  const directory = paths.dirname(executable);
  const library = libraryName(platform);
  if (platform === "darwin") return { library: paths.join(directory, "..", "Frameworks", library), data: paths.join(directory, "..", "Resources", pinned.dataName) };
  if (platform === "win32") return { library: paths.join(directory, library), data: paths.join(directory, pinned.dataName) };
  const owned = paths.join(directory, "..", "lib", "ownmcp");
  return { library: paths.join(owned, library), data: paths.join(owned, pinned.dataName) };
};

export class UnicodeUnavailable extends Schema.TaggedError<UnicodeUnavailable>()("UnicodeUnavailable", {
  reason: Schema.Literals(["Absent", "DataMismatch", "Unloadable", "VersionMismatch", "Unqualified"]),
  path: Schema.String,
  detail: Schema.String,
}) {}

export interface UnicodeInfo extends UnicodeFiles {
  readonly librarySha256: string;
  readonly dataSha256: string;
  readonly versions: Versions;
}

export interface UnicodeService {
  readonly info: UnicodeInfo;
  readonly nfc: (text: string) => Normalized;
  readonly graphemes: (text: string) => Int32Array;
  readonly literalRanges: (body: string, query: string, limit?: number) => ReadonlyArray<Range>;
  readonly originalRange: (map: Int32Array, range: Range) => Range;
}

export class Unicode extends Context.Service<Unicode, UnicodeService>()("ownmcp/mirror/Unicode") {}

const unavailable = (reason: UnicodeUnavailable["reason"], file: string) => (cause: unknown) =>
  new UnicodeUnavailable({ reason, path: file, detail: cause instanceof Error ? cause.message : String(cause) });

const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

const present = (file: string) =>
  Effect.gen(function* () {
    const found = yield* Effect.try({ try: () => lstatSync(file, { throwIfNoEntry: false }), catch: unavailable("Unloadable", file) });
    if (found === undefined) return yield* new UnicodeUnavailable({ reason: "Absent", path: file, detail: "no file exists at this path" });
  });

const serviceOf = (icu: Icu, info: UnicodeInfo): UnicodeService => ({
  info,
  nfc: icu.nfc,
  graphemes: icu.graphemes,
  literalRanges: (body, query, limit) => literalRanges(icu, body, query, limit),
  originalRange,
});

export interface Digests {
  readonly librarySha256: string;
  readonly dataSha256: string;
}

export const selected =
  (choice: UnicodeChoice | undefined) =>
  ({ librarySha256, dataSha256 }: Digests) =>
    choice !== undefined && choice.librarySha256 === librarySha256 && choice.dataSha256 === dataSha256;

export const unicodeAt = (files: UnicodeFiles, qualified?: (digests: Digests) => boolean) =>
  Effect.gen(function* () {
    yield* present(files.library);
    yield* present(files.data);
    const data = yield* Effect.try({ try: () => new Uint8Array(readFileSync(files.data)), catch: unavailable("Unloadable", files.data) });
    const dataSha256 = sha256(data);
    if (dataSha256 !== pinned.dataSha256) return yield* new UnicodeUnavailable({ reason: "DataMismatch", path: files.data, detail: `the data has sha256 ${dataSha256}, and the engine pins ${pinned.dataSha256}` });
    const librarySha256 = yield* Effect.try({ try: () => sha256(readFileSync(files.library)), catch: unavailable("Unloadable", files.library) });
    if (qualified !== undefined && !qualified({ librarySha256, dataSha256 }))
      return yield* new UnicodeUnavailable({ reason: "Unqualified", path: files.library, detail: `the library has sha256 ${librarySha256}, and the ICU selection for ${process.platform} does not name it` });
    const icu = yield* Effect.try({ try: () => loadIcu(files.library, data), catch: unavailable("Unloadable", files.library) });
    const { versions } = icu;
    if (versions.icu !== pinned.icu || versions.unicode !== pinned.unicode || versions.data !== pinned.data)
      return yield* new UnicodeUnavailable({ reason: "VersionMismatch", path: files.library, detail: `the library reads ICU ${versions.icu}, Unicode ${versions.unicode} and data ${versions.data}` });
    return serviceOf(icu, { ...files, librarySha256, dataSha256, versions });
  });

export const layerAt = (files: UnicodeFiles) => Layer.effect(Unicode)(unicodeAt(files));

export const layerInstalled = Layer.effect(Unicode)(Effect.suspend(() => unicodeAt(installedUnicode(), selected(unicodeChoiceOf(process.platform)))));
