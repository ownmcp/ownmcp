import { describe, expect, test } from "bun:test";
import path from "node:path";
import { type BoundElement, luminanceIn, render, schemeOf, type Size, sizer, textWithoutCard, themer } from "./render.ts";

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

describe("the endpoint's text of a result without a card", () => {
  test("joins the text blocks and leaves markup and other blocks as they are", () => {
    const result = { content: [{ type: "text", text: "Denied <b>now</b>" }, { type: "image", data: "aGk=", text: "no" }, { type: "text", text: "Ask the user" }] };
    expect(textWithoutCard(result)).toBe("Denied <b>now</b>\nAsk the user");
  });

  test("gives the sentence for a person in place of the text blocks", () => {
    const content = [{ type: "text", text: "Engine advice: Ask the user" }];
    expect([textWithoutCard({ content, _meta: { "ownmcp/sentence": "Not allowed <b>here</b>" } }), textWithoutCard({ content, _meta: { "ownmcp/sentence": 7 } })]).toEqual(["Not allowed <b>here</b>", "Engine advice: Ask the user"]);
  });

  test("gives no text for a result with a card, also an empty one, and empty text for a result without any", () => {
    const content = [{ type: "text", text: "{}" }];
    expect([textWithoutCard({ content, _meta: { "ownmcp/card": { a: "x" } } }), textWithoutCard({ content, _meta: { "ownmcp/card": {} } }), textWithoutCard({ _meta: {} }), textWithoutCard(undefined)]).toEqual([undefined, undefined, "", ""]);
  });
});

describe("the endpoint's size reports", () => {
  test("sends whole pixels once per change of the height or the width", () => {
    const sent: Array<Size> = [];
    const report = sizer((size) => sent.push(size));
    for (const [width, height] of [[480, 51.2], [480, 51.9], [480, 90], [320, 90], [320, 90]] as const) report({ width, height });
    expect(sent).toEqual([
      { width: 480, height: 52 },
      { width: 480, height: 90 },
      { width: 320, height: 90 },
    ]);
  });

  test("leaves out a growth that the host caused, and sends a new width, a smaller height and a later growth", () => {
    const sent: Array<Size> = [];
    const report = sizer((size) => sent.push(size));
    for (const [width, height, grownByHost] of [[480, 100, false], [480, 116, true], [480, 90, true], [320, 140, true], [320, 200, false]] as const) report({ width, height }, grownByHost);
    expect(sent).toEqual([
      { width: 480, height: 100 },
      { width: 480, height: 90 },
      { width: 320, height: 140 },
      { width: 320, height: 200 },
    ]);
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

  test("takes the scheme of the host, then the one whose text is easier to read on its background, then none", () => {
    const foreground = { light: 0.003, dark: 0.955 };
    const chosen = [schemeOf("dark", 1, foreground), schemeOf("light", 0, foreground), schemeOf(undefined, 1, foreground), schemeOf("sepia", 0.01, foreground), schemeOf(undefined, undefined, foreground)];
    expect(chosen).toEqual(["dark", "light", "light", "dark", undefined]);
  });

  test("reads the luminance of a computed color, and none of a color that lets all of the page through", () => {
    expect(["color(xyz-d65 0.95 1 1.08)", "color(xyz-d65 0.1 0.2 0.3 / 0.5)", "color(xyz-d65 0 0 0 / 0)", "rgba(0, 0, 0, 0)"].map(luminanceIn)).toEqual([1, 0.2, undefined, undefined]);
  });
});
