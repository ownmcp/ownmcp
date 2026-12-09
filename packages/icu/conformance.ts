import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { gunzipSync } from "node:zlib";
import { literalRanges, originalRange, type Range, type Service } from "./index.ts";
import manifest from "./source-manifest.json";

export interface Check {
  readonly check: "graphemes" | "normalization" | "unlisted" | "offsets" | "boundaries";
  readonly total: number;
  readonly failed: number;
  readonly firstFailure: string | undefined;
}

export interface Fixtures {
  readonly graphemes: ReadonlyArray<{ readonly line: number; readonly text: string; readonly boundaries: ReadonlyArray<number> }>;
  readonly normalization: ReadonlyArray<{ readonly line: number; readonly columns: readonly [string, string, string, string, string] }>;
  readonly listed: ReadonlySet<number>;
  readonly offsets: ReadonlyArray<{ readonly name: string; readonly body: string; readonly query: string; readonly ranges: ReadonlyArray<Range> }>;
}

export class FixtureMismatch extends Error {}

export const fixtureDirectory = path.join(import.meta.dir, "test");

const pinned: Readonly<Record<string, { readonly sha256: string }>> = manifest.unicode.files;

const unicodeFile = (directory: string, name: string) => {
  const relative = `test/unicode/${name}.gz`;
  const text = gunzipSync(readFileSync(path.join(directory, "unicode", `${name}.gz`)));
  const digest = createHash("sha256").update(text).digest("hex");
  if (digest !== pinned[relative]?.sha256) throw new FixtureMismatch(`${relative} holds sha256 ${digest}, and the manifest pins ${pinned[relative]?.sha256}`);
  return new TextDecoder().decode(text).split("\n");
};

const scalars = (hex: string) => String.fromCodePoint(...hex.trim().split(/\s+/u).filter((part) => part !== "").map((part) => Number.parseInt(part, 16)));

export const loadFixtures = (directory = fixtureDirectory): Fixtures => {
  const graphemes = unicodeFile(directory, "GraphemeBreakTest.txt").flatMap((raw, index) => {
    const content = raw.split("#")[0]?.trim() ?? "";
    if (content === "") return [];
    let text = "";
    const boundaries: number[] = [];
    for (const token of content.split(/\s+/u)) {
      if (token === "÷") boundaries.push(text.length);
      else if (token !== "×") text += String.fromCodePoint(Number.parseInt(token, 16));
    }
    return [{ line: index + 1, text, boundaries }];
  });
  let part = "";
  const listed = new Set<number>();
  const normalization = unicodeFile(directory, "NormalizationTest.txt").flatMap((raw, index) => {
    if (raw.startsWith("@")) {
      part = raw.split(/\s/u)[0] ?? "";
      return [];
    }
    const content = raw.split("#")[0]?.trim() ?? "";
    if (content === "") return [];
    const [c1 = "", c2 = "", c3 = "", c4 = "", c5 = ""] = content.split(";");
    if (part === "@Part1") listed.add(Number.parseInt(c1, 16));
    return [{ line: index + 1, columns: [scalars(c1), scalars(c2), scalars(c3), scalars(c4), scalars(c5)] as const }];
  });
  const offsets = JSON.parse(readFileSync(path.join(directory, "offsets.json"), "utf8"));
  return { graphemes, normalization, listed, offsets };
};

const counted = (check: Check["check"], results: ReadonlyArray<string | undefined>): Check => {
  const failures = results.filter((result) => result !== undefined);
  return { check, total: results.length, failed: failures.length, firstFailure: failures[0] };
};

const same = (left: ArrayLike<number>, right: ArrayLike<number>) => left.length === right.length && Array.from(left).every((value, index) => value === right[index]);

export const graphemeCheck = (service: Service, fixtures: Fixtures) =>
  counted(
    "graphemes",
    fixtures.graphemes.map(({ line, text, boundaries }) => (same(service.graphemes(text), boundaries) ? undefined : `GraphemeBreakTest.txt line ${line}`)),
  );

export const normalizationCheck = (service: Service, fixtures: Fixtures) =>
  counted(
    "normalization",
    fixtures.normalization.map(({ line, columns: [c1, c2, c3, c4, c5] }) => {
      const nfc = (text: string) => service.nfc(text).text;
      const passed = nfc(c1) === c2 && nfc(c2) === c2 && nfc(c3) === c2 && nfc(c4) === c4 && nfc(c5) === c4;
      return passed ? undefined : `NormalizationTest.txt line ${line}`;
    }),
  );

export const unlistedCheck = (service: Service, fixtures: Fixtures) => {
  const results: Array<string | undefined> = [];
  for (let scalar = 0; scalar <= 0x10ffff; scalar += 1) {
    if ((scalar >= 0xd800 && scalar <= 0xdfff) || fixtures.listed.has(scalar)) continue;
    const text = String.fromCodePoint(scalar);
    results.push(service.nfc(text).text === text ? undefined : `U+${scalar.toString(16).toUpperCase().padStart(4, "0")}`);
  }
  return counted("unlisted", results);
};

export const offsetCheck = (service: Service, fixtures: Fixtures) =>
  counted(
    "offsets",
    fixtures.offsets.map(({ name, body, query, ranges }) => (JSON.stringify(literalRanges(service, body, query)) === JSON.stringify(ranges) ? undefined : name)),
  );

export interface BoundaryCheck extends Check {
  readonly fallbacks: number;
}

const boundaryFailure = (service: Service, text: string) => {
  const original = Array.from(service.graphemes(text));
  const normalized = service.nfc(text);
  const target = Array.from(service.graphemes(normalized.text));
  const forward = new Map<number, number>();
  for (let index = 0; index + 1 < normalized.map.length; index += 2) forward.set(normalized.map[index] ?? 0, normalized.map[index + 1] ?? 0);
  const lost = original.find((boundary) => !target.includes(forward.get(boundary) ?? -1));
  if (lost !== undefined) return { fallbacks: normalized.fallbacks, failure: `original boundary ${lost} maps to no normalized boundary` };
  const widened = target
    .slice(1)
    .map((end, index) => originalRange(normalized.map, [target[index] ?? 0, end]))
    .find(([start, stop]) => {
      const at = original.indexOf(start);
      return at === -1 || original[at + 1] !== stop;
    });
  return { fallbacks: normalized.fallbacks, failure: widened === undefined ? undefined : `a normalized grapheme maps back to [${widened.join(", ")}]` };
};

export const boundaryCheck = (service: Service, fixtures: Fixtures): BoundaryCheck => {
  const texts = fixtures.normalization.flatMap(({ line, columns: [c1] }) => [
    { name: `NormalizationTest.txt line ${line}`, text: c1 },
    { name: `NormalizationTest.txt line ${line} after a line feed`, text: `\n${c1}` },
  ]);
  const results = texts.map(({ name, text }) => {
    const { fallbacks, failure } = boundaryFailure(service, text);
    return { fallbacks, failure: failure === undefined ? undefined : `${name}: ${failure}` };
  });
  return { ...counted("boundaries", results.map(({ failure }) => failure)), fallbacks: results.reduce((sum, { fallbacks }) => sum + fallbacks, 0) };
};

export const conformance = (service: Service, fixtures = loadFixtures()): ReadonlyArray<Check> => [
  graphemeCheck(service, fixtures),
  normalizationCheck(service, fixtures),
  unlistedCheck(service, fixtures),
  offsetCheck(service, fixtures),
  boundaryCheck(service, fixtures),
];

export const expectedTotals = { graphemes: 853, normalization: 20_171, unlisted: 1_094_910, boundaries: 40_342 } as const;
