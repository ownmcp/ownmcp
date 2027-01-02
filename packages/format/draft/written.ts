import { Schema } from "effect";
import { ReplayCases } from "../cases.ts";
import { readmeFile } from "../directory.ts";
import { RecipeDocument } from "../document.ts";
import { dialect } from "../profile.ts";
import type { Json } from "../source.ts";
import { isObject } from "../values.ts";
import type { Steps } from "./places.ts";
import { textOf } from "./texts.ts";

export type TextKind = "key" | "constant" | "text";

export interface Written {
  readonly file: "recipe.json" | "icon.svg" | "cases.json" | typeof readmeFile;
  readonly at: string;
  readonly text: string;
  readonly isKey: boolean;
  readonly kind: TextKind;
  readonly isOurs: boolean;
}

interface Shape {
  readonly $ref?: string;
  readonly type?: string;
  readonly enum?: ReadonlyArray<Json>;
  readonly anyOf?: ReadonlyArray<Shape>;
  readonly items?: Shape;
  readonly properties?: Readonly<Record<string, Shape>>;
  readonly patternProperties?: Readonly<Record<string, Shape>>;
  readonly additionalProperties?: Shape | false;
}

const jsonType: Shape = { enum: ["object", "array", "string", "boolean", "integer", "number", "null"] };
const bound: Shape = { type: "number" };
const authorSchema: Shape = {
  get properties() {
    return authorWords;
  },
};
const authorWords: Readonly<Record<string, Shape>> = {
  $schema: { enum: [dialect] },
  $ref: {},
  $defs: { additionalProperties: authorSchema },
  type: { anyOf: [jsonType, { items: jsonType }] },
  properties: { additionalProperties: authorSchema },
  additionalProperties: authorSchema,
  items: authorSchema,
  ...Object.fromEntries(["minItems", "maxItems", "minLength", "maxLength", "minimum", "maximum"].map((name) => [name, bound])),
  ...Object.fromEntries(["required", "const", "enum", "title", "description", "examples", "default"].map((name) => [name, {}])),
};

const formats = new Map<Schema.Top, { readonly shape: Shape; readonly definitions: Readonly<Record<string, Shape>> }>();

const formatOf = (codec: Schema.Top) => {
  const known = formats.get(codec);
  if (known !== undefined) return known;
  const { schema, definitions } = Schema.toJsonSchemaDocument(Schema.toEncoded(codec), { onExcessProperty: "error" });
  const made = { shape: schema as Shape, definitions: definitions as Readonly<Record<string, Shape>> };
  formats.set(codec, made);
  return made;
};

interface Leaf {
  readonly at: Steps;
  readonly text: string;
  readonly isKey: boolean;
  readonly isOurs: boolean;
}

const leavesIn = (codec: Schema.Top, document: Json): ReadonlyArray<Leaf> => {
  const { shape, definitions } = formatOf(codec);
  const opened = (one: Shape): ReadonlyArray<Shape> => {
    const target = one.$ref === undefined ? undefined : definitions[one.$ref.replace("#/$defs/", "")];
    return target === undefined ? [one, ...(one.anyOf ?? []).flatMap(opened)] : opened(target);
  };
  const walk = (value: Json, at: Steps, shapes: ReadonlyArray<Shape>): ReadonlyArray<Leaf> => {
    if (Array.isArray(value)) {
      const items = shapes.flatMap((one) => (one.items === undefined ? [] : opened(one.items)));
      return (value as ReadonlyArray<Json>).flatMap((item, index) => walk(item, [...at, index], items));
    }
    if (isObject(value)) {
      return Object.entries(value).flatMap(([name, item]) => {
        const declared = shapes.flatMap(({ properties = {} }) => (Object.hasOwn(properties, name) ? (properties[name] ?? []) : []));
        const isSchema = (name === "input" || name === "schema") && declared.some((one) => Object.keys(one).length === 0);
        const open = shapes.flatMap(({ patternProperties = {}, additionalProperties }) => [...Object.values(patternProperties), ...(additionalProperties ? [additionalProperties] : [])]);
        const next = isSchema ? [authorSchema] : declared.length > 0 ? declared : open;
        return [{ at: [...at, name], text: name, isKey: true, isOurs: declared.length > 0 }, ...walk(item, [...at, name], next.flatMap(opened))];
      });
    }
    const text = textOf(value);
    const isOurs = shapes.some(({ type, enum: words }) => words?.includes(value) === true || (typeof value === "number" && (type === "number" || type === "integer")));
    return text === undefined ? [] : [{ at, text, isKey: false, isOurs }];
  };
  return walk(document, [], opened(shape));
};

const constantPlace = /\.(?:request|proof)\.(?:query\.\d+\.(?:value|tuple)|headers|body|slots\.[^.]+\.(?:otherwise|map))(?:\.|$)|\.(?:input|schema)\.(?:.*\.)?(?:const|enum|examples|default)(?:\.|$)/u;

const textPlace = /^name$|(?<!\.bindings)\.(?:description|title|label|group|provider|html|css)$/u;

const reference = /^(?:#\/\$defs\/([A-Za-z]\w*)|\{([A-Za-z]\w{0,63})\})$/u;

export const writtenIn = (recipe: RecipeDocument, cases: Json): ReadonlyArray<Written> => {
  const leaves = [
    ...leavesIn(RecipeDocument, JSON.parse(JSON.stringify(recipe)) as Json).map((leaf) => ({ file: "recipe.json" as const, ...leaf, at: leaf.at.join(".") })),
    ...leavesIn(ReplayCases, cases).map((leaf) => ({ file: "cases.json" as const, ...leaf, at: leaf.at.join(".") })),
  ];
  const keys = new Set(leaves.filter(({ isKey, isOurs }) => isKey && !isOurs).map(({ text }) => text));
  const isReference = (text: string) => {
    const [, definition, slot] = reference.exec(text) ?? [];
    return keys.has(definition ?? slot ?? "");
  };
  const kindOf = ({ file, at, text, isKey }: (typeof leaves)[number]): TextKind => {
    if (isKey) return "key";
    if (file === "recipe.json" && constantPlace.test(at)) return "constant";
    if (file === "recipe.json" && textPlace.test(at)) return "text";
    return keys.has(text) ? "key" : "constant";
  };
  return leaves.map((leaf) => ({ ...leaf, kind: kindOf(leaf), isOurs: leaf.isOurs || (!leaf.isKey && isReference(leaf.text)) }));
};

const quoted = (values: string) => String.raw`\s*=\s*(?:"${values}"|'${values}')`;
const numbers = String.raw`[\d\s,.%Ee+-]*`;
const ourDrawing = new RegExp(
  [
    String.raw`<\?xml(?:\s+(?:version|encoding|standalone)${quoted(String.raw`(?:1\.0|utf-8|yes|no)`)})*\s*\?>`,
    String.raw`<\/?(?:svg|g|path|circle|ellipse|rect|line|polyline|polygon|title|desc)(?![\w:.-])`,
    String.raw`\sxmlns${quoted(String.raw`http:\/\/www\.w3\.org\/2000\/svg`)}`,
    String.raw`\sd${quoted(String.raw`[MLHVCSQTAZE\d\s,;.+-]*`)}`,
    String.raw`\s(?:viewBox|points|x|y|width|height|cx|cy|r|rx|ry|x1|y1|x2|y2|stroke-width|stroke-miterlimit)${quoted(numbers)}`,
    String.raw`\stransform${quoted(String.raw`(?:(?:matrix|translate|scale|rotate|skewX|skewY)\(${numbers}\)[\s,]*)*`)}`,
    String.raw`\s(?:fill|stroke|fill-rule|clip-rule|stroke-linecap|stroke-linejoin)${quoted(String.raw`(?:none|black|currentColor|#[\da-f]{3,8}|evenodd|nonzero|butt|round|square|miter|bevel)`)}`,
  ].join("|"),
  "giu",
);

export const iconWritten = (icon: string): { readonly whole: Written; readonly pieces: ReadonlyArray<Written> } => {
  const rest = icon.replaceAll(ourDrawing, " ");
  const written = (text: string): Written => ({ file: "icon.svg", at: "", text, isKey: false, kind: "text", isOurs: false });
  return { whole: written(rest), pieces: rest.split(/[<>]/u).map((text) => written(text.trim())) };
};

export const readmeWritten = (text: string): ReadonlyArray<Written> => text.split(/\r?\n[^\S\n]*\r?\n/u).map((paragraph, index) => ({ file: readmeFile, at: String(index), text: paragraph.trim(), isKey: false, kind: "text", isOurs: false }));
