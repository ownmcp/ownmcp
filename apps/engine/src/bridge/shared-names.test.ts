import { describe, expect, test } from "bun:test";
import path from "node:path";
import { Capabilities } from "@ownmcp.dev/bridge-sdk/capabilities";
import { Schema } from "effect";
import { isShared } from "./shared-names.ts";

const root = path.resolve(import.meta.dir, "../../../..");

const shipped = [...new Bun.Glob("{bridges,fixtures,packages}/*/capabilities.json").scanSync(root)];

describe("a name that many people share", () => {
  for (const name of ["com", "co.uk", "github.io", "amazonaws.com", "cloudfront.net", "googleapis.com", "ck", "foo.ck", "kawasaki.jp", "other.kawasaki.jp", "xn--55qx5d.cn", "on.aws"]) {
    test(`${name} is shared`, () => {
      expect(isShared(name)).toBe(true);
    });
  }

  for (const name of ["whatsapp.net", "line-scdn.net", "www.ck", "city.kawasaki.jp", "someone.github.io", "chat.invented.example"]) {
    test(`${name} has one owner`, () => {
      expect(isShared(name)).toBe(false);
    });
  }

  test("no shipped bridge claims every host below a shared name", async () => {
    expect(shipped).not.toBeEmpty();
    const capabilities = await Promise.all(shipped.map(async (file) => Schema.decodeUnknownSync(Capabilities)(await Bun.file(path.join(root, file)).json())));
    const families = capabilities.flatMap(({ requests }) => requests.map(({ destination }) => destination).filter((destination) => destination.includes("://*.")));
    expect(families).not.toBeEmpty();
    expect(families.filter((destination) => isShared(destination.slice(destination.indexOf("*.") + 2)))).toEqual([]);
  });
});
