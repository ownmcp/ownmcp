import { isolateDirection, isolateLanguage } from "@ownmcp/format/view";
import { cardMeta } from "./card.ts";
import { isStyleKey } from "./style.ts";

type Fields = Readonly<Record<string, unknown>>;

export type BoundElement = { readonly dataset: { readonly field?: string | undefined }; textContent: string | null; lang: string; dir: string };

export type StyleTarget = { setProperty(name: string, value: string): void; removeProperty(name: string): unknown };

const isFields = (value: unknown): value is Fields => typeof value === "object" && value !== null;

export const at = (value: unknown, ...path: readonly string[]): unknown => path.reduce<unknown>((current, key) => (isFields(current) ? current[key] : undefined), value);

const textOf = (value: unknown) => {
  const text = typeof value === "string" || typeof value === "number" ? value : at(value, "text");
  return typeof text === "string" || typeof text === "number" ? String(text) : "";
};

export const render = (fields: Iterable<BoundElement>, result: unknown) => {
  for (const field of fields) {
    const value = at(result, "_meta", cardMeta, field.dataset.field ?? "");
    field.textContent = textOf(value);
    field.lang = isolateLanguage(at(value, "lang"));
    field.dir = isolateDirection(at(value, "dir"));
  }
};

export const themer = (style: StyleTarget) => {
  const applied = new Set<string>();
  return (variables: unknown) => {
    for (const name of applied) style.removeProperty(name);
    applied.clear();
    if (!isFields(variables)) return;
    for (const [name, value] of Object.entries(variables)) {
      if (!isStyleKey(name) || typeof value !== "string") continue;
      style.setProperty(name, value);
      applied.add(name);
    }
  };
};
