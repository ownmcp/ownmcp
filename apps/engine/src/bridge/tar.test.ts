import { describe, expect, test } from "bun:test";
import { Result } from "effect";
import { crafted, furtherArchives } from "../../test/bridge/archives.ts";
import { readTar } from "./tar.ts";

const decisionOf = (tar: Uint8Array) => Result.match(readTar(tar), { onSuccess: (members) => members.map(({ path }) => path), onFailure: (reason) => reason });

describe("the archive of a package", () => {
  for (const { id, what, refusal, paths, tar } of [...crafted, ...furtherArchives]) {
    test(`${id}: ${refusal === undefined ? "admits" : "refuses"} ${what}`, () => {
      expect<unknown>(decisionOf(tar())).toEqual(refusal ?? paths);
    });
  }

  test("keeps the bytes of each member", () => {
    const [plain] = crafted;
    const members = Result.getOrThrow(readTar(plain?.tar() ?? new Uint8Array()));
    expect(members.map(({ bytes }) => Buffer.from(bytes).toString("latin1"))).toEqual(['{"name":"x"}', "export{}", "\0asm\u0001\0\0\0"]);
  });
});
