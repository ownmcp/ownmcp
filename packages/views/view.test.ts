import { describe, expect, test } from "bun:test";
import { ViewRejected } from "@ownmcp.dev/format/view";
import { syntheticProfile } from "./build.ts";
import { endpoint } from "./endpoint.ts";
import { endpointScript } from "./generate-endpoint.ts";
import { BuildRejected, buildView, checkEndpoint, readLimit, type ViewSource } from "./view.ts";

const profile = await syntheticProfile();

const padded = (padding: string): ViewSource => ({ recipe: "synthetic", template: `<p>${padding}</p>`, css: "", bindings: {} });

const paddingFor = (readBytes: number) => {
  const missing = readBytes - buildView(padded(""), endpoint).readBytes;
  return '"'.repeat(Math.floor(missing / 2)) + "a".repeat(missing % 2);
};

const reason = (run: () => unknown) => {
  try {
    run();
    return undefined;
  } catch (error) {
    if (error instanceof ViewRejected || error instanceof BuildRejected) return error.reason;
    throw error;
  }
};

describe("the view build", () => {
  test("injects exactly the one endpoint script into one HTML document", () => {
    const { html } = buildView(profile, endpoint);
    expect(html.match(/<script/gi)).toEqual(["<script"]);
    expect(html).toContain(`<script type="module">${endpoint}</script></body></html>`);
    expect(html.match(/<html/gi)).toEqual(["<html"]);
  });

  test("puts each bound field of the profile in its own isolate", () => {
    const { html } = buildView(profile, endpoint);
    for (const field of ["displayName", "headline", "location", "connections", "about"]) expect(html).toContain(`<bdi data-field="${field}" lang="" dir="auto"></bdi>`);
  });

  test("addresses the view by its recipe and a digest, and a changed template, endpoint or binding gets a new address", () => {
    const built = buildView(profile, endpoint);
    expect(built.uri).toMatch(/^ui:\/\/synthetic\/[0-9a-f]{64}\.html$/);
    expect(buildView(profile, endpoint).uri).toBe(built.uri);
    const others = [buildView({ ...profile, template: profile.template.replace("connections</p>", "contacts</p>") }, endpoint), buildView(profile, `${endpoint};`), buildView({ ...profile, bindings: { ...profile.bindings, about: "#/summary" } }, endpoint)];
    expect(new Set([built, ...others].map(({ uri }) => uri)).size).toBe(4);
  });

  test("addresses a view of a recipe whose id starts with a digit", () => {
    expect(buildView({ ...profile, recipe: "9gag" }, endpoint).uri).toStartWith("ui://9gag/");
  });

  test("selects each field of the card by its binding, and leaves out a field the output lacks", () => {
    const { meta } = buildView({ recipe: "synthetic", template: "<p>{{ title }} {{ author }} {{ missing }}</p>", css: "", bindings: { title: "#/head/line", author: "#/people/1", missing: "#/none" } }, endpoint);
    expect(meta({ title: "wrong", head: { line: "Right" }, people: ["Ada", "Pat"] })).toEqual({ "ownmcp/card": { title: "Right", author: "Pat" } });
  });

  test("puts the sentence of a refused call beside the place of the card", () => {
    expect(buildView(profile, endpoint).refusal("Not allowed.")).toEqual({ "ownmcp/sentence": "Not allowed." });
  });

  test("builds a view that shows one field with a long pointer many times within ten seconds", () => {
    const { html } = buildView({ recipe: "synthetic", template: "{{ a }}".repeat(12_000), css: "", bindings: { a: `#/${"b/".repeat(10_000)}c` } }, endpoint);
    expect(html.match(/data-field="a"/g)).toHaveLength(12_000);
  }, 10_000);

  test("refuses two fields that select the same part of the output, so that a card holds each part once", () => {
    const reasonOf = (bindings: Record<string, string>) => reason(() => buildView({ recipe: "synthetic", template: "<p>{{ a }}{{ b }}{{ c }}</p>", css: "", bindings }, endpoint));
    expect([reasonOf({ a: "#/x", b: "#/y", c: "#/x" }), reasonOf({ a: "#/x/y", b: "#/x-z", c: "#/x" }), reasonOf({ a: "#/x", b: "#", c: "#/y" }), reasonOf({ a: "#/x", b: "#/xy", c: "#/x-y" })]).toEqual(["overlapping-binding", "overlapping-binding", "overlapping-binding", undefined]);
  });

  test("refuses a template with a field that no binding selects", () => {
    expect(reason(() => buildView({ ...profile, bindings: {} }, endpoint))).toBe("unbound-field");
  });

  test("records an encoded read within the limit and refuses a remote style sheet", () => {
    expect(buildView(profile, endpoint).readBytes).toBeLessThanOrEqual(readLimit);
    expect(reason(() => buildView({ ...profile, css: "@import 'https://example.com/a.css';" }, endpoint))).toBe("css-remote");
  });

  test("builds a document with many escaped characters whose encoded read holds exactly the limit", () => {
    const built = buildView(padded(paddingFor(readLimit)), endpoint);
    expect(built.readBytes).toBe(readLimit);
    expect(new TextEncoder().encode(JSON.stringify(built.read)).byteLength).toBe(1_044_480);
  });

  test("fails the build when the encoded read holds one byte more", () => {
    const source = padded(paddingFor(readLimit + 1));
    expect(new TextEncoder().encode(source.template).byteLength).toBeLessThan(readLimit / 2);
    expect(reason(() => buildView(source, endpoint))).toBe("size");
  });

  test("ships the bundle of the endpoint's source", async () => {
    expect(endpoint).toBe(await endpointScript());
  });

  test("refuses an endpoint that parses a value as markup", () => {
    expect(reason(() => checkEndpoint("for(const e of f)e.innerHTML=v"))).toBe("unescaped-binding");
    expect(reason(() => checkEndpoint('const a="</script>"'))).toBe("endpoint-markup");
  });
});
