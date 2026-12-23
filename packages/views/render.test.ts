import { describe, expect, test } from "bun:test";
import path from "node:path";
import { type BoundElement, render, themer } from "./render.ts";

const profile: unknown = await Bun.file(path.join(import.meta.dir, "synthetic", "profile.json")).json();

const bound = (field: string): BoundElement & { innerHTML?: string } => ({ dataset: { field }, textContent: null, lang: "", dir: "auto" });

const rendered = (result: unknown, ...names: readonly string[]) => {
  const fields = names.map(bound);
  render(fields, result);
  return Object.fromEntries(fields.map(({ dataset, textContent, lang, dir, innerHTML }) => [dataset.field, { textContent, lang, dir, innerHTML }]));
};

describe("the endpoint's rendering of bound fields", () => {
  test("inserts every value as text, markup included", () => {
    expect(rendered(profile, "headline", "connections").headline).toEqual({
      textContent: "Synthetic Systems engineer <img src=x onerror=alert(1)>",
      lang: "",
      dir: "auto",
      innerHTML: undefined,
    });
  });

  test("applies a valid language and a valid direction", () => {
    expect(rendered(profile, "location").location).toMatchObject({ textContent: "القاهرة", lang: "ar", dir: "rtl" });
  });

  test("sets an unknown language to empty and an unknown direction to auto", () => {
    expect(rendered(profile, "about").about).toMatchObject({ textContent: "Builds test fixtures.", lang: "", dir: "auto" });
  });

  test("applies the language and the direction independently", () => {
    const result = { _meta: { "ownmcp/card": { a: { text: "x", lang: "de", dir: "down" }, b: { text: "y", lang: "?", dir: "rtl" } } } };
    expect(rendered(result, "a", "b")).toMatchObject({ a: { lang: "de", dir: "auto" }, b: { lang: "", dir: "rtl" } });
  });

  test("renders a number as text and an absent field as empty text", () => {
    expect(rendered(profile, "connections", "missing")).toMatchObject({ connections: { textContent: "512" }, missing: { textContent: "" } });
  });
});

describe("the endpoint's host theme", () => {
  test("sets the known style variables and removes those a replacement lacks", () => {
    const properties = new Map<string, string>();
    const apply = themer({ setProperty: (name, value) => properties.set(name, value), removeProperty: (name) => properties.delete(name) });
    apply({ "--color-text-primary": "red", "--color-text-secondary": "blue", color: "green", "--unknown": "x" });
    expect(Object.fromEntries(properties)).toEqual({ "--color-text-primary": "red", "--color-text-secondary": "blue" });
    apply({ "--color-text-primary": "black" });
    expect(Object.fromEntries(properties)).toEqual({ "--color-text-primary": "black" });
  });
});
