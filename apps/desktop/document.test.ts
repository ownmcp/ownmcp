import { expect, test } from "bun:test";
import path from "node:path";

const rootAttributes = async (html: string) => {
  const attributes = new Map<string, string | null>();
  await new HTMLRewriter()
    .on("html", {
      element(element) {
        for (const name of ["lang", "dir"]) attributes.set(name, element.getAttribute(name));
      },
    })
    .transform(new Response(html))
    .text();
  return Object.fromEntries(attributes);
};

test("the window document declares English written left to right", async () => {
  const html = await Bun.file(path.join(import.meta.dir, "index.html")).text();
  expect(await rootAttributes(html)).toEqual({ lang: "en", dir: "ltr" });
});
