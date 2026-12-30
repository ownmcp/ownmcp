import { afterAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { updateList } from "./public-suffixes.ts";

const work = await mkdtemp(path.join(tmpdir(), "public-suffixes-"));

afterAll(() => rm(work, { recursive: true, force: true }));

const listOf = (version: string, { count = 9_000, more = "", end = "// ===END PRIVATE DOMAINS===\n" } = {}) => `// The licence of the list\n\n// VERSION: ${version}\n\n${Array.from({ length: count }, (_, index) => `n${index}.example\n`).join("")}${more}${end}`;

const held = listOf("2026-12-01_08-00-00_UTC");

const moduleWith = (list: string) => `export const publicSuffixList = \`${list}\`;\n`;

const update = async (answer: () => Response) => {
  const file = path.join(work, `${crypto.randomUUID()}.ts`);
  await Bun.write(file, moduleWith(held));
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: ({ url }) => (url.endsWith("/moved") ? new Response(listOf("2026-12-23_14-22-00_UTC")) : answer()) });
  try {
    const refusal = await updateList(file, server.url.href).then(() => undefined, (error: Error) => error.message);
    return { refusal, written: await Bun.file(file).text() };
  } finally {
    await server.stop(true);
  }
};

describe("the update of the Public Suffix List", () => {
  test("takes a newer list as it is", async () => {
    const newer = listOf("2026-12-23_14-22-00_UTC", { more: "公司.cn\n" });
    expect(await update(() => new Response(newer))).toEqual({ refusal: undefined, written: moduleWith(newer) });
  });

  const refused: readonly (readonly [what: string, answer: () => Response])[] = [
    ["an older list", () => new Response(listOf("2026-11-30_08-00-00_UTC"))],
    ["half a list", () => new Response(listOf("2026-12-23_14-22-00_UTC", { count: 4_500 }))],
    ["a list without its end", () => new Response(listOf("2026-12-23_14-22-00_UTC", { end: "" }))],
    ["a page", () => new Response("<!doctype html><title>Sign in</title>", { headers: { "content-type": "text/html" } })],
    ["an error", () => new Response(listOf("2026-12-23_14-22-00_UTC"), { status: 503 })],
    ...["// `;\n", "// ${1}\n", "// \\u0041\n", "// line\r\n"].map((more) => [`a list with ${JSON.stringify(more)}`, () => new Response(listOf("2026-12-23_14-22-00_UTC", { more }))] as const),
    ["another address", () => Response.redirect("/moved", 302)],
  ];

  for (const [what, answer] of refused) {
    test(`leaves the file as it is for ${what}`, async () => {
      const { refusal, written } = await update(answer);
      expect(refusal).toBeString();
      expect(written).toBe(moduleWith(held));
    });
  }
});
