import { createHash } from "node:crypto";
import { bodyOf, compileSelector, select, type Selector } from "@ownmcp.dev/format/selector";
import type { Json } from "@ownmcp.dev/format/source";
import { checkStyleSheet, compileTemplate, ViewRejected } from "@ownmcp.dev/format/view";
import { Result } from "effect";
import { cardMeta, sentenceMeta } from "./card.ts";
import { defaults } from "./tokens.ts";

export const readLimit = 1_044_480;
export const viewMime = "text/html;profile=mcp-app";

export type BuildRejection = "endpoint-markup" | "unescaped-binding" | "unbound-field" | "overlapping-binding" | "size";

export class BuildRejected extends Error {
  override readonly name = "BuildRejected";
  constructor(
    readonly reason: BuildRejection,
    detail: string,
  ) {
    super(`${reason}: ${detail}`);
  }
}

export type ViewSource = { readonly recipe: string; readonly template: string; readonly css: string; readonly bindings: Readonly<Record<string, string>> };

export type ViewRead = {
  readonly contents: readonly [
    {
      readonly uri: string;
      readonly mimeType: typeof viewMime;
      readonly text: string;
      readonly _meta: { readonly ui: { readonly csp: { readonly connectDomains: readonly []; readonly resourceDomains: readonly []; readonly frameDomains: readonly [] } } };
    },
  ];
};

export type BuiltView = { readonly uri: string; readonly html: string; readonly read: ViewRead; readonly readBytes: number; readonly meta: (output: Json) => { readonly [cardMeta]: { readonly [field: string]: Json } }; readonly refusal: (sentence: string) => { readonly [sentenceMeta]: string } };

const defaultStyle = Object.entries(defaults).map(([name, value]) => `${name}:${value};`).join("");

const baseStyle = `:where(html){${defaultStyle}color-scheme:var(--ownmcp-theme,light dark);font-family:var(--font-sans);color:var(--color-text-primary)}:where(body){background:var(--color-background-primary)}`;

const recipeId = /^[a-z0-9-]+$/;
const markupSinks = /\b(?:innerHTML|outerHTML|insertAdjacentHTML|createContextualFragment|srcdoc|write(?:ln)?\s*\()/;

export const checkEndpoint = (script: string) => {
  if (/<\/script|<!--/i.test(script)) throw new BuildRejected("endpoint-markup", "the endpoint script holds </script or <!--");
  const sink = markupSinks.exec(script)?.[0];
  if (sink !== undefined) throw new BuildRejected("unescaped-binding", `the endpoint script reaches ${sink}, which parses a value as markup`);
};

export const viewUri = (recipe: string, html: string, bound: ReadonlyArray<readonly [string, string]>) => {
  if (!recipeId.test(recipe)) throw new Error(`"${recipe}" is no recipe id of lowercase letters, digits and hyphens.`);
  return `ui://${recipe}/${createHash("sha256").update(JSON.stringify([html, bound])).digest("hex")}.html`;
};

export const viewRead = (uri: string, html: string): ViewRead => ({
  contents: [{ uri, mimeType: viewMime, text: html, _meta: { ui: { csp: { connectDomains: [], resourceDomains: [], frameDomains: [] } } } }],
});

export const readSize = (read: ViewRead) => new TextEncoder().encode(JSON.stringify(read)).byteLength;

const selectorOf = (field: string, bindings: ViewSource["bindings"]): Selector => {
  const fragment = Object.hasOwn(bindings, field) ? bindings[field] : undefined;
  const selector = fragment === undefined ? undefined : Result.getOrUndefined(compileSelector(fragment));
  if (selector === undefined) throw new BuildRejected("unbound-field", `the template shows ${field}, and no binding selects it`);
  return selector;
};

const checkOverlap = (selectors: ReadonlyMap<string, Selector>) => {
  const places = [...selectors].map(([field, { fragment }]) => ({ field, place: `${fragment}/` })).toSorted((a, b) => (a.place < b.place ? -1 : 1));
  for (const [index, { field, place }] of places.entries()) {
    const next = places[index + 1];
    if (next?.place.startsWith(place)) throw new BuildRejected("overlapping-binding", `${field} and ${next.field} select the same part of the result`);
  }
};

const cardOf = (selectors: ReadonlyMap<string, Selector>) => (output: Json) => {
  const body = bodyOf(output);
  const card = [...selectors].flatMap(([field, selector]) => {
    const value = Result.getOrUndefined(select(body, selector));
    return value === undefined ? [] : [[field, value] as const];
  });
  return { [cardMeta]: Object.fromEntries(card) };
};

export const buildView = (source: ViewSource, endpoint: string): BuiltView => {
  const { html: body, fields } = compileTemplate(source.template);
  checkStyleSheet(source.css);
  checkEndpoint(endpoint);
  const selectors = new Map([...new Set(fields)].map((field) => [field, selectorOf(field, source.bindings)] as const));
  checkOverlap(selectors);
  const html = `<!doctype html><html lang="en" dir="ltr"><head><meta charset="utf-8"><style>${baseStyle}${source.css}</style></head><body>${body}<script type="module">${endpoint}</script></body></html>`;
  const uri = viewUri(source.recipe, html, [...selectors].map(([field, { fragment }]) => [field, fragment] as const));
  const read = viewRead(uri, html);
  const readBytes = readSize(read);
  if (readBytes > readLimit) throw new BuildRejected("size", `the encoded read of ${uri} holds ${readBytes} bytes, above the limit of ${readLimit}`);
  return { uri, html, read, readBytes, meta: cardOf(selectors), refusal: (sentence) => ({ [sentenceMeta]: sentence }) };
};

export const rejectionOf = (build: () => BuiltView): Result.Result<BuiltView, string> =>
  Result.try({
    try: build,
    catch: (error) => {
      if (error instanceof ViewRejected || error instanceof BuildRejected) return error.reason;
      throw error;
    },
  });
