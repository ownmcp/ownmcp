import { isolateDirection, isolateLanguage } from "@ownmcp/format/view";
import { cardMeta, sentenceMeta } from "./card.ts";
import { isStyleKey } from "./style.ts";

type Fields = Readonly<Record<string, unknown>>;

export type BoundElement = { readonly dataset: { readonly field?: string | undefined }; textContent: string | null; lang: string; dir: string };

export type Size = { readonly width: number; readonly height: number };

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

export const textWithoutCard = (result: unknown): string | undefined => {
  if (isFields(at(result, "_meta", cardMeta))) return undefined;
  const sentence = at(result, "_meta", sentenceMeta);
  if (typeof sentence === "string") return sentence;
  const content = at(result, "content");
  return Array.isArray(content) ? content.flatMap((block: unknown) => (at(block, "type") === "text" ? [textOf(block)] : [])).join("\n") : "";
};

export const sizer = (send: (size: Size) => void) => {
  let sent: Size | undefined;
  return ({ width, height }: Size, grownByHost = false) => {
    const size = { width: Math.ceil(width), height: Math.ceil(height) };
    if (size.width === sent?.width && (size.height === sent.height || (grownByHost && size.height > sent.height))) return;
    sent = size;
    send(size);
  };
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

export const schemer = (style: Pick<StyleTarget, "setProperty">) => (theme: unknown) => {
  if (theme === "light" || theme === "dark") style.setProperty("--ownmcp-theme", theme);
};
