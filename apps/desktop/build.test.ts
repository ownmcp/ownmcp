import { expect, test } from "bun:test";
import { build, type Rollup } from "vite";

const markers = ["__OWNMCP_GATE__", "fixture inbox", "Follow-ups"];

const bundled = async (mode: string) => {
  const result = await build({ root: import.meta.dir, mode, logLevel: "silent", build: { write: false } });
  const outputs = (Array.isArray(result) ? result : [result]) as ReadonlyArray<Rollup.RollupOutput>;
  const text = outputs
    .flatMap((output) => output.output)
    .map((file) => (file.type === "chunk" ? file.code : typeof file.source === "string" ? file.source : ""))
    .join("\n");
  return markers.filter((marker) => text.includes(marker));
};

test("the default build carries no gate hook and no fixture", async () => {
  expect(await bundled("production")).toEqual([]);
});

test("the gate build carries the gate hook and the fixtures", async () => {
  expect(await bundled("gate")).toEqual(markers);
});
