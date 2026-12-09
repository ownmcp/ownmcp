import path from "node:path";

export const spdxListVersion = "3.29.0";

export const spdxIds = ["Apache-2.0", "MIT", "BSD-2-Clause", "BSD-3-Clause", "ISC", "0BSD", "Elastic-2.0"] as const;

export type SpdxId = (typeof spdxIds)[number];

type Field = "year" | "holder";

const placeholders: { readonly [I in SpdxId]: ReadonlyArray<readonly [literal: string, field: Field]> } = {
  "Apache-2.0": [],
  MIT: [
    ["<year>", "year"],
    ["<copyright holders>", "holder"],
  ],
  "BSD-2-Clause": [
    ["<year>", "year"],
    ["<owner>", "holder"],
  ],
  "BSD-3-Clause": [
    ["<year>", "year"],
    ["<owner>", "holder"],
  ],
  ISC: [
    ["<year>", "year"],
    ["<owner>", "holder"],
  ],
  "0BSD": [
    ["YEAR", "year"],
    ["AUTHOR EMAIL", "holder"],
  ],
  "Elastic-2.0": [],
};

const patterns: { readonly [F in Field]: string } = {
  year: String.raw`(\d{4}(?:-\d{4})?)`,
  holder: String.raw`([^\u0000-\u001f\u007f]{1,120})`,
};

export const fixtureOf = (id: SpdxId) => path.join(import.meta.dir, "fixtures", "licences", `${id}.txt`);

export const normalized = (text: string) => text.replaceAll("\r\n", "\n");

const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/gu, String.raw`\$&`);

export interface Template {
  readonly id: SpdxId;
  readonly text: string;
  readonly fields: ReadonlyArray<Field>;
  readonly pattern: RegExp;
}

const templateOf = (id: SpdxId, text: string): Template => {
  let rest = normalized(text);
  let source = "";
  for (const [literal, field] of placeholders[id]) {
    const at = rest.indexOf(literal);
    if (at < 0) throw new Error(`${id}: the reviewed text holds no placeholder ${literal}`);
    source += escaped(rest.slice(0, at)) + patterns[field];
    rest = rest.slice(at + literal.length);
  }
  return { id, text: normalized(text), fields: placeholders[id].map(([, field]) => field), pattern: new RegExp(`^${source}${escaped(rest)}$`, "u") };
};

export const loadTemplates = async (): Promise<ReadonlyArray<Template>> => Promise.all(spdxIds.map(async (id) => templateOf(id, await Bun.file(fixtureOf(id)).text())));

export type Values = Readonly<Partial<Record<Field, string>>>;

export type Rendered = { readonly id: SpdxId; readonly values: Values };

export const render = (template: Template, values: Readonly<Record<Field, string>>) =>
  placeholders[template.id].reduce((text, [literal, field]) => text.replace(literal, () => values[field]), template.text);

export const licenceOf = (templates: ReadonlyArray<Template>, text: string): Rendered | undefined => {
  const candidate = normalized(text);
  for (const template of templates) {
    const match = template.pattern.exec(candidate);
    if (match !== null) return { id: template.id, values: Object.fromEntries(template.fields.map((field, index) => [field, match[index + 1] ?? ""])) };
  }
  return undefined;
};

export const isSpdxId = (id: string): id is SpdxId => spdxIds.some((known) => known === id);
