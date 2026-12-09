import { describe, expect, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { selection, unicodeSelection } from "./selection.ts";
import { scratch } from "./test/support.ts";

const check = (record: object, command = "check") =>
  scratch(async (directory) => {
    const file = path.join(directory, "build-record.json");
    await writeFile(file, JSON.stringify({ compiler: "clang", exports: [], libraries: [], ...record }));
    const child = Bun.spawn([process.execPath, path.join(import.meta.dir, "selection.ts"), command, file], { stdout: "pipe", stderr: "pipe" });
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

  test.each(["linux", "win32", "darwin"] as const)("check-unicode accepts the selected %s ICU library and data and refuses another library, data or target", async (platform) => {
    const { target, librarySha256, dataSha256 } = unicodeSelection[platform];
    const other = (digest: string) => digest.replace(/^./u, (first) => (first === "0" ? "1" : "0"));
    const outcomes = [
      await check({ target, sha256: librarySha256, data: dataSha256 }, "check-unicode"),
      await check({ target, sha256: other(librarySha256), data: dataSha256 }, "check-unicode"),
      await check({ target, sha256: librarySha256, data: other(dataSha256) }, "check-unicode"),
      await check({ target: "freebsd-x64", sha256: librarySha256, data: dataSha256 }, "check-unicode"),
    ];
    expect(outcomes).toEqual([0, 1, 1, 1]);
  });
});
