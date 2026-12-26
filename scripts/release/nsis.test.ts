import { describe, expect, onTestFinished, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fallbackDirectory, pinned, readToolchain, type Toolchain, toolchainProblems } from "./nsis.ts";

const sound: Toolchain = {
  nsisPath: "D:\\a\\_temp\\nsis-3.13",
  compiler: "D:\\a\\_temp\\nsis-3.13\\makensis.exe",
  version: pinned.version,
  sha256: pinned.compiler,
  fallback: [],
};

describe("the makensis record", () => {
  test("accepts the pinned NSIS 3.13 at NSIS_PATH", () => {
    expect(toolchainProblems(sound)).toEqual([]);
  });

  test("names an unset NSIS_PATH, another version, other bytes and the bundler's own download", () => {
    expect(toolchainProblems({ ...sound, nsisPath: undefined, compiler: undefined, version: undefined, sha256: undefined })).toEqual([
      "NSIS_PATH is unset, so the bundler takes makensis from PATH",
    ]);
    expect(toolchainProblems({ ...sound, version: "v3.11", sha256: "0".repeat(64), fallback: ["C:\\Users\\runneradmin\\AppData\\Local\\tauri\\NSIS-3.13"] })).toEqual([
      `${sound.compiler} reports v3.11, and the release pins NSIS ${pinned.version}`,
      `${sound.compiler} has SHA-256 ${"0".repeat(64)}, and the release pins ${pinned.compiler}`,
      "the bundler downloaded its own NSIS into C:\\Users\\runneradmin\\AppData\\Local\\tauri\\NSIS-3.13",
    ]);
  });

  test("reads a missing compiler and the bundler's fallback directory from disk", () => {
    const root = mkdtempSync(path.join(tmpdir(), "ownmcp-nsis-"));
    onTestFinished(() => rmSync(root, { recursive: true, force: true }));
    const nsisPath = path.join(root, "nsis-3.13");
    const tools = path.join(root, "tauri");
    mkdirSync(nsisPath);
    mkdirSync(path.join(tools, fallbackDirectory), { recursive: true });
    expect(toolchainProblems(readToolchain(nsisPath, tools))).toEqual([
      `${nsisPath} holds no makensis.exe`,
      `the bundler downloaded its own NSIS into ${path.join(tools, fallbackDirectory)}`,
    ]);
  });
});
