import { describe, expect, test } from "bun:test";
import { checkLogo, logoSizeLimit } from "./brand.ts";

const encode = (text: string) => new TextEncoder().encode(text);
const logo = (body: string, root = 'viewBox="0 0 24 24"') => `<?xml version="1.0" encoding="UTF-8"?>\n<svg xmlns="http://www.w3.org/2000/svg" ${root}><title>Fixture</title>${body}</svg>\n`;
const valid = logo('<path fill="#111111" d="M2 2h20v20H2z"/><circle cx="12" cy="12" r="4" style="fill: #111111"/>');
const kindsOf = (text: string) => checkLogo(encode(text)).map(({ kind }) => kind);
const sized = (bytes: number) => valid.replace("<title>Fixture</title>", `<title>Fixture${"x".repeat(bytes - encode(valid).length)}</title>`);

describe("checkLogo", () => {
  test("accepts the one-colour control and a file of exactly 8,192 bytes", () => {
    expect(kindsOf(valid)).toEqual([]);
    expect(encode(sized(logoSizeLimit)).length).toBe(8192);
    expect(kindsOf(sized(logoSizeLimit))).toEqual([]);
  });

  test("refuses a file of 8,193 bytes", () => {
    expect(kindsOf(sized(logoSizeLimit + 1))).toEqual(["size"]);
  });

  test("refuses a second colour, also through a style declaration", () => {
    expect(kindsOf(logo('<path fill="#111111" d="M0 0h1v1z"/><path fill="#ffffff" d="M1 1h1v1z"/>'))).toEqual(["colour"]);
    expect(kindsOf(logo('<path fill="#111111" style="stroke: red" d="M0 0h1v1z"/>'))).toEqual(["colour"]);
  });

  test("refuses a wrong or missing viewBox", () => {
    expect(kindsOf(logo("", 'viewBox="0 0 32 32"'))).toEqual(["viewBox"]);
    expect(kindsOf(logo("", 'width="24"'))).toEqual(["viewBox"]);
  });

  test("refuses script, raster content and external references", () => {
    expect(kindsOf(logo("<script>alert(1)</script>"))).toEqual(["script"]);
    expect(kindsOf(logo('<path onclick="x()" d="M0 0"/>'))).toEqual(["script"]);
    expect(kindsOf(logo('<image href="data:image/png;base64,iVBORw0KGgo="/>'))).toEqual(["raster", "raster"]);
    expect(kindsOf(logo('<use href="https://example.com/icons.svg#a"/>'))).toEqual(["externalReference"]);
    expect(kindsOf(logo('<path fill="url(https://example.com/p.svg#g)" d="M0 0"/>'))).toEqual(["externalReference"]);
    expect(kindsOf(logo('<use href="#local"/>'))).toEqual([]);
  });

  test("refuses markup outside the one-colour form", () => {
    expect(kindsOf(logo('<linearGradient id="g"/><foreignObject/>'))).toEqual(["element", "element"]);
    expect(kindsOf(`<!DOCTYPE svg [<!ENTITY x SYSTEM "file:///etc/passwd">]>${valid}`)).toContain("syntax");
    expect(kindsOf(logo('<path fill="u&#114;l(https://e.com/x)" d="M0 0"/>'))).toContain("syntax");
    expect(kindsOf('<g viewBox="0 0 24 24"/>')).toContain("root");
  });
});
