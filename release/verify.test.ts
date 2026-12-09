import { afterAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { cases, run } from "./fixtures/cases.ts";
import { minisignProblem, publicKeyOf } from "./verify.ts";

const root = await mkdtemp(path.join(tmpdir(), "release-verify-"));
afterAll(() => rm(root, { recursive: true, force: true }));

describe("release:verify", () => {
  cases.forEach((entry, index) => {
    test(entry.name, async () => {
      const { staging, problems } = await run(entry, path.join(root, String(index)));
      const expected = entry.expected(staging);
      if ("contains" in expected) expect(problems).toContain(expected.contains);
      else expect(problems).toEqual(expected.map((wanted) => (typeof wanted === "string" ? wanted : expect.stringMatching(wanted))));
    });
  });
});

describe("Tauri updater signatures", () => {
  test("a signature from tauri signer 2.12.6 verifies its bytes and refuses changed bytes", async () => {
    const fixture = path.join(import.meta.dir, "fixtures", "tauri");
    const payload = new Uint8Array(await Bun.file(path.join(fixture, "payload.txt")).arrayBuffer());
    const signature = await Bun.file(path.join(fixture, "payload.txt.sig")).text();
    const [, line] = Buffer.from(await Bun.file(path.join(fixture, "updater.key.pub")).text(), "base64").toString("utf8").split("\n");
    const key = publicKeyOf(line ?? "");
    if (key === undefined) throw new Error("The fixture holds no minisign public key.");
    expect(key.keyId).toBe("1B025F258FE3D8AA");
    expect(minisignProblem(signature, payload, key)).toBeUndefined();
    expect(minisignProblem(signature, new Uint8Array([...payload, 0x0a]), key)).toBe("does not verify the staged bytes");
  });
});
