import { describe, expect, test } from "bun:test";
import { contained, cxxCompilerOf, dataFile, inspect, libraryFile, toolchainOf } from "./build.ts";
import { boundaryCheck, expectedTotals, graphemeCheck, loadFixtures, normalizationCheck, offsetCheck, unlistedCheck } from "./conformance.ts";
import { loadIcu } from "./index.ts";

const icu = loadIcu(libraryFile(), new Uint8Array(await Bun.file(dataFile()).arrayBuffer()));
const fixtures = loadFixtures();

describe("the engine-owned ICU4C 79.1 library", () => {
  test("reads ICU 79.1 with Unicode 18.0 and data 79.1", () => {
    expect(icu.versions).toEqual({ icu: "79.1", unicode: "18.0", data: "79.1" });
  });

  test("passes all 853 grapheme break vectors of Unicode 18", () => {
    expect(graphemeCheck(icu, fixtures)).toEqual({ check: "graphemes", total: expectedTotals.graphemes, failed: 0, firstFailure: undefined });
  });

  test("keeps the NFC invariants of all 20,171 normalization rows", () => {
    expect(normalizationCheck(icu, fixtures)).toEqual({ check: "normalization", total: expectedTotals.normalization, failed: 0, firstFailure: undefined });
  });

  test("keeps all 1,094,910 unlisted scalars unchanged under NFC", () => {
    expect(unlistedCheck(icu, fixtures)).toEqual({ check: "unlisted", total: expectedTotals.unlisted, failed: 0, firstFailure: undefined });
  });

  test("maps each literal match of the offset corpus back to its original range", () => {
    expect(offsetCheck(icu, fixtures)).toEqual({ check: "offsets", total: fixtures.offsets.length, failed: 0, firstFailure: undefined });
  });

  test("maps every original grapheme boundary of 40,342 normalization texts to a normalized one and back", () => {
    expect(boundaryCheck(icu, fixtures)).toEqual({ check: "boundaries", total: expectedTotals.boundaries, failed: 0, firstFailure: undefined, fallbacks: 0 });
  });

  test("keys the build cache on the version output of the compiler that builds it", async () => {
    const version = Bun.spawnSync([cxxCompilerOf(), "--version"]).stdout.toString().trim();
    expect(await toolchainOf()).toContain(version);
  });

  test("exports only its own functions and imports no ICU and no C++ runtime library", async () => {
    expect(contained(await inspect(libraryFile()))).toEqual({ extraExports: [], missingExports: [], forbiddenLibraries: [] });
  });
});
