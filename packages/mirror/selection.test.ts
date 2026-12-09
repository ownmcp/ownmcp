import { describe, expect, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { selection } from "./selection.ts";
import { scratch } from "./test/support.ts";

const check = (record: object) =>
  scratch(async (directory) => {
    const file = path.join(directory, "build-record.json");
    await writeFile(file, JSON.stringify({ compiler: "clang", exports: [], libraries: [], ...record }));
    const child = Bun.spawn([process.execPath, path.join(import.meta.dir, "selection.ts"), "check", file], { stdout: "pipe", stderr: "pipe" });
    return child.exited;
  });

describe("the selection check", () => {
  test.each(["linux", "win32"] as const)("accepts the selected %s digest and refuses any other digest or target", async (platform) => {
    const { target, sha256 } = selection[platform];
    const other = sha256.replace(/^./u, (first) => (first === "0" ? "1" : "0"));
    expect([await check({ target, sha256 }), await check({ target, sha256: other }), await check({ target: `${platform}-arm64`, sha256 })]).toEqual([0, 1, 1]);
  });

  test("passes the held darwin build with any digest and refuses a target without a selection", async () => {
    expect([await check({ target: "darwin-arm64", sha256: "0".repeat(64) }), await check({ target: "freebsd-x64", sha256: selection.linux.sha256 })]).toEqual([0, 1]);
  });
});
