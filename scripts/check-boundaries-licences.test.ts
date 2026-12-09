import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { fixtureOf, isSpdxId, licenceOf, loadTemplates, normalized, render, spdxIds } from "./check-boundaries-licences.ts";

const release = {
  "Apache-2.0": "074e6e32c86a4c0ef8b3ed25b721ca23aca83df277cd88106ef7177c354615ff",
  MIT: "b05785f9f18e6716bab63424b11454513b9943a222595b70411009202fc592b5",
  "BSD-2-Clause": "f32fb3b417a194167cfad068223fc975ba96c5960513a10f66a3c28720aec1df",
  "BSD-3-Clause": "5a93d5831e1297ab10fe643e1a631e83be392896da14ee2951285a79012df69d",
  ISC: "521c6f0ed8e64736684f89843d16a4df6b4b7449acbcfc6ca6630a3037ca8c53",
  "0BSD": "e3f18c71e10d673590eb9856c1d79dd3b4b0d65404efb5e8584dbede7edd608b",
  "Elastic-2.0": "6448026f2e06ab3da9ed8ddda686694bba37179e88db92dea6d4aab516c957ea",
} as const;

const templates = await loadTemplates();
const templateOf = (id: (typeof spdxIds)[number]) => {
  const found = templates.find((template) => template.id === id);
  if (found === undefined) throw new Error(`no template for ${id}`);
  return found;
};
const rendered = (id: (typeof spdxIds)[number], year = "2026", holder = "Ada Lovelace <ada@example.org>") => render(templateOf(id), { year, holder });
const substituted = ["MIT", "BSD-2-Clause", "BSD-3-Clause", "ISC", "0BSD"] as const;

describe("licence templates", () => {
  test("each of the seven fixtures is the text of SPDX License List Data 3.29.0", async () => {
    const digests = await Promise.all(spdxIds.map(async (id) => [id, createHash("sha256").update(normalized(await Bun.file(fixtureOf(id)).text())).digest("hex")]));
    expect(Object.fromEntries(digests)).toEqual(release);
  });

  test("a text rendered with a year and a holder matches its id and both values, and the two stock texts match unrendered", () => {
    expect(substituted.map((id) => licenceOf(templates, rendered(id)))).toEqual(
      substituted.map((id) => ({ id, values: { year: "2026", holder: "Ada Lovelace <ada@example.org>" } })),
    );
    expect(substituted.map((id) => licenceOf(templates, rendered(id, "2019-2026", "x".repeat(120)))?.values)).toEqual(substituted.map(() => ({ year: "2019-2026", holder: "x".repeat(120) })));
    expect(["Apache-2.0", "Elastic-2.0"].map((id) => licenceOf(templates, templates.find((template) => template.id === id)?.text ?? ""))).toEqual([
      { id: "Apache-2.0", values: {} },
      { id: "Elastic-2.0", values: {} },
    ]);
    expect(substituted.map((id) => licenceOf(templates, rendered(id, "2026", "x".repeat(121))))).toEqual(substituted.map(() => undefined));
  });

  test("Windows line endings match, and an added clause, a removed line or an empty text match nothing", () => {
    const mit = rendered("MIT");
    expect(licenceOf(templates, mit.replaceAll("\n", "\r\n"))?.id).toBe("MIT");
    expect(licenceOf(templates, `${mit}\nThe licensee may not host this software.\n`)).toBeUndefined();
    expect(licenceOf(templates, mit.split("\n").toSpliced(4, 1).join("\n"))).toBeUndefined();
    expect(licenceOf(templates, `${templateOf("Elastic-2.0").text}Additional clause.\n`)).toBeUndefined();
    expect(licenceOf(templates, "")).toBeUndefined();
  });

  test("a year outside its bound, a holder across lines or with a control character and an id outside the list are refused", () => {
    const holders = ["Ada\nLovelace", "Ada\u0085Lovelace", "Ada\u2028Lovelace", "Ada\u2029Lovelace", "Ada\u009fLovelace"];
    expect(substituted.map((id) => [licenceOf(templates, rendered(id, "20265")), licenceOf(templates, rendered(id, "2026-")), ...holders.map((holder) => licenceOf(templates, rendered(id, "2026", holder)))])).toEqual(
      substituted.map(() => [undefined, undefined, ...holders.map(() => undefined)]),
    );
    expect(["GPL-3.0-only", "AGPL-3.0-only", "mit", "", ...spdxIds].map(isSpdxId)).toEqual([false, false, false, false, ...spdxIds.map(() => true)]);
  });
});
