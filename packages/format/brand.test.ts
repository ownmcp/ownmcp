import { describe, expect, test } from "bun:test";
import { checkLogo, logoSizeLimit } from "./brand.ts";

const encode = (text: string) => new TextEncoder().encode(text);
const namespace = 'xmlns="http://www.w3.org/2000/svg"';
const logo = (body: string, root = `${namespace} viewBox="0 0 24 24" fill="#111111"`) => `<?xml version="1.0" encoding="UTF-8"?>\n<svg ${root}><title>Fixture</title>${body}</svg>\n`;
const valid = logo('<path d="M2 2h20v20H2z"/><circle cx="12" cy="12" r="4" fill="none"/>');
const kindsOf = (text: string) => checkLogo(encode(text)).map(({ kind }) => kind);
const sized = (bytes: number) => valid.replace("<title>Fixture</title>", `<title>Fixture${"x".repeat(bytes - encode(valid).length)}</title>`);

describe("checkLogo", () => {
  test("accepts the one-colour control and a file of exactly 8,192 bytes", () => {
    expect(kindsOf(valid)).toEqual([]);
    expect(encode(sized(logoSizeLimit)).length).toBe(8192);
    expect(kindsOf(sized(logoSizeLimit))).toEqual([]);
  });

  test("accepts a plain path in the default black and one equal root fill and stroke", () => {
    expect(kindsOf(logo('<path d="M0 0h1v1z"/>', `${namespace} viewBox="0 0 24 24"`))).toEqual([]);
    expect(kindsOf(logo('<path d="M0 0h1v1z"/>', `${namespace} viewBox="0 0 24 24" fill="currentColor" stroke="currentColor"`))).toEqual([]);
    expect(kindsOf(logo('<path d="M0 0h1v1z"/>', `${namespace} viewBox="0 0 24 24" fill="none" stroke="#111111"`))).toEqual([]);
  });

  test("refuses a file of 8,193 bytes", () => {
    expect(kindsOf(sized(logoSizeLimit + 1))).toEqual(["size"]);
  });

  test("refuses a second colour on a child, on the root and through the default fill", () => {
    expect(kindsOf(logo('<rect width="10" height="10" fill="red"/><rect x="12" width="10" height="10"/>', `${namespace} viewBox="0 0 24 24"`))).toEqual(["colour"]);
    expect(kindsOf(logo('<path d="M0 0" stroke="#111111"/>'))).toEqual(["colour"]);
    expect(kindsOf(logo("", `${namespace} viewBox="0 0 24 24" fill="#111111" stroke="#ffffff"`))).toEqual(["colour"]);
    expect(kindsOf(logo("", `${namespace} viewBox="0 0 24 24" stroke="red"`))).toEqual(["colour"]);
    expect(kindsOf(logo("", `${namespace} viewBox="0 0 24 24" color="red"`))).toEqual(["colour"]);
  });

  test("refuses style attributes and elements, also with comments or escapes", () => {
    expect(kindsOf(logo('<path style="/* note */fill:blue" d="M0 0"/>'))).toEqual(["style"]);
    expect(kindsOf(logo("<style>path{fill:red}</style>"))).toEqual(["style"]);
    expect(kindsOf(logo('<path d="M0 0"/>', `${namespace} viewBox="0 0 24 24" fill='u\\72l("https://example.com/paint.svg#p")'`))).toEqual(["syntax"]);
  });

  test("refuses a wrong or missing viewBox, a duplicate attribute and a root outside the SVG namespace", () => {
    expect(kindsOf(logo("", `${namespace} viewBox="0 0 32 32"`))).toEqual(["viewBox"]);
    expect(kindsOf(logo("", `${namespace} width="24"`))).toEqual(["viewBox"]);
    expect(kindsOf(`<svg ${namespace} viewBox="0 0 24 24" viewBox="0 0 24 24"/>`)).toEqual(["syntax"]);
    expect(kindsOf('<svg xmlns="urn:not-svg" viewBox="0 0 24 24"/>')).toEqual(["root"]);
    expect(kindsOf('<svg viewBox="0 0 24 24"/>')).toEqual(["root"]);
  });

  test("refuses script, raster content and external references", () => {
    expect(kindsOf(logo("<script>alert(1)</script>"))).toEqual(["script"]);
    expect(kindsOf(logo('<path onclick="x()" d="M0 0"/>'))).toEqual(["script"]);
    expect(kindsOf(logo('<image href="data:image/png;base64,iVBORw0KGgo="/>'))).toEqual(["raster", "raster"]);
    expect(kindsOf(logo('<use href="https://example.com/icons.svg#a"/>'))).toEqual(["externalReference"]);
    expect(kindsOf(logo('<path clip-path="url(https://example.com/p.svg#g)" d="M0 0"/>'))).toEqual(["externalReference"]);
    expect(kindsOf(logo('<use href="#local"/>'))).toEqual([]);
  });

  test("refuses markup outside the one-colour form", () => {
    expect(kindsOf(logo('<linearGradient id="g"/><foreignObject/>'))).toEqual(["element", "element"]);
    expect(kindsOf(`<!DOCTYPE svg [<!ENTITY x SYSTEM "file:///etc/passwd">]>${valid}`)).toContain("syntax");
    expect(kindsOf(logo('<path clip-path="u&#114;l(https://e.com/x)" d="M0 0"/>'))).toContain("syntax");
    expect(kindsOf(`<g ${namespace} viewBox="0 0 24 24"/>`)).toContain("root");
  });
});
