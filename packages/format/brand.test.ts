import { describe, expect, test } from "bun:test";
import { checkLogo, logoSizeLimit } from "./brand.ts";

const encode = (text: string) => new TextEncoder().encode(text);
const namespace = 'xmlns="http://www.w3.org/2000/svg"';
const logo = (body: string, root = `${namespace} viewBox="0 0 24 24" fill="#111111"`) => `<?xml version="1.0" encoding="UTF-8"?>\n<svg ${root}><title>Fixture</title>${body}</svg>\n`;
const valid = logo('<path d="M2 2h20v20H2z" fill-rule="evenodd"/><circle cx="12" cy="12" r="4" transform="rotate(45 12 12)" aria-hidden="true"/>');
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
    expect(kindsOf(logo('<path d="M0 0h1v1z" stroke-width="2"/>', `${namespace} viewBox="0 0 24 24" fill="currentColor" stroke="currentColor"`))).toEqual([]);
    expect(kindsOf(logo('<path d="M0 0h1v1z"/>', `${namespace} viewBox="0,0,24,24" fill="none" stroke="#111111"`))).toEqual([]);
    expect(kindsOf(logo("<desc>A &amp; B &lt;3</desc>"))).toEqual([]);
  });

  test("refuses a file of 8,193 bytes", () => {
    expect(kindsOf(sized(logoSizeLimit + 1))).toEqual(["size"]);
  });

  test("refuses a second colour through a child paint or the root fill and stroke", () => {
    expect(kindsOf(logo('<rect width="10" height="10" fill="red"/><rect x="12" width="10" height="10"/>', `${namespace} viewBox="0 0 24 24"`))).toEqual(["attribute"]);
    expect(kindsOf(logo('<path d="M0 0" stroke="#111111"/>'))).toEqual(["attribute"]);
    expect(kindsOf(logo("", `${namespace} viewBox="0 0 24 24" fill="#111111" stroke="#ffffff"`))).toEqual(["colour"]);
    expect(kindsOf(logo("", `${namespace} viewBox="0 0 24 24" stroke="red"`))).toEqual(["colour"]);
    expect(kindsOf(logo("", `${namespace} viewBox="0 0 24 24" color="red"`))).toEqual(["attribute"]);
  });

  test("refuses every attribute outside the allowlist, also ones that change colour without a paint", () => {
    for (const attribute of ['filter="invert(1)"', 'opacity="0.5"', 'fill-opacity="0.5"', 'stroke-opacity="0.5"', 'mask="m"', 'xml:base="https://example.com/"', 'class="x"']) {
      expect({ attribute, kinds: kindsOf(logo(`<rect width="10" height="10" ${attribute}/>`)) }).toEqual({ attribute, kinds: ["attribute"] });
    }
    expect(kindsOf(logo('<rect width="10" height="10"/>', `${namespace} viewBox="0 0 24 24" version="1.1"`))).toEqual(["attribute"]);
  });

  test("refuses style attributes and elements, also with comments or escapes", () => {
    expect(kindsOf(logo('<path style="/* note */fill:blue" d="M0 0"/>'))).toEqual(["style"]);
    expect(kindsOf(logo("<style>path{fill:red}</style>"))).toEqual(["style"]);
    expect(kindsOf(logo('<path d="M0 0"/>', `${namespace} viewBox="0 0 24 24" fill='u\\72l("https://example.com/paint.svg#p")'`))).toEqual(["syntax"]);
  });

  test("refuses a wrong, missing or malformed viewBox, a duplicate attribute and a root outside the SVG namespace", () => {
    expect(kindsOf(logo("", `${namespace} viewBox="0 0 32 32"`))).toEqual(["viewBox"]);
    expect(kindsOf(logo("", `${namespace} width="24"`))).toEqual(["viewBox"]);
    expect(kindsOf(`<svg ${namespace} viewBox="0,,0 24 24"/>`)).toEqual(["viewBox"]);
    expect(kindsOf(`<svg ${namespace} viewBox="0 0 24 24 0"/>`)).toEqual(["viewBox"]);
    expect(kindsOf(`<svg ${namespace} viewBox="0 0 24 24" viewBox="0 0 24 24"/>`)).toEqual(["syntax"]);
    expect(kindsOf('<svg xmlns="urn:not-svg" viewBox="0 0 24 24"/>')).toEqual(["root"]);
    expect(kindsOf('<svg viewBox="0 0 24 24"/>')).toEqual(["root"]);
  });

  test("refuses text with a bare ampersand and an attribute name outside the XML Name production", () => {
    expect(kindsOf(`<svg ${namespace} viewBox="0 0 24 24"><title>A & B</title></svg>`)).toEqual(["syntax"]);
    expect(kindsOf(`<svg ${namespace} viewBox="0 0 24 24"><title>A &#38; B</title></svg>`)).toEqual(["syntax"]);
    expect(kindsOf(`<svg ${namespace} viewBox="0 0 24 24"><path @="x"/></svg>`)).toEqual(["syntax", "attribute"]);
  });

  test("refuses a misplaced or foreign XML declaration, a malformed comment and a character outside XML character data", () => {
    expect(kindsOf(`<svg ${namespace} viewBox="0 0 24 24"><?xml version="1.0"?><path d="M0 0h24v24H0z"/></svg>`)).toEqual(["syntax"]);
    expect(kindsOf(` <?xml version="1.0"?><svg ${namespace} viewBox="0 0 24 24"/>`)).toEqual(["syntax"]);
    expect(kindsOf(logo("<!--bad--comment-->"))).toEqual(["syntax"]);
    expect(kindsOf(logo("<!--ends with--->"))).toEqual(["syntax"]);
    expect(kindsOf(logo("<title>A\u0001B</title>"))).toEqual(["syntax"]);
    expect(kindsOf(logo("<!-- a comment - with single hyphens -->"))).toEqual([]);
    expect(kindsOf(`<?xml version="1.0" encoding="UTF-16"?><svg ${namespace} viewBox="0 0 24 24"/>`)).toEqual(["syntax"]);
    expect(kindsOf(`<?xml version="1.0" standalone="true"?><svg ${namespace} viewBox="0 0 24 24"/>`)).toEqual(["syntax"]);
    expect(kindsOf(`<?xml version='1.0' encoding='utf-8' standalone='yes'?><svg ${namespace} viewBox="0 0 24 24"/>`)).toEqual([]);
  });

  test("refuses script, raster content and references", () => {
    expect(kindsOf(logo("<script>alert(1)</script>"))).toEqual(["script"]);
    expect(kindsOf(logo('<path onclick="x()" d="M0 0"/>'))).toEqual(["script"]);
    expect(kindsOf(logo('<image href="data:image/png;base64,iVBORw0KGgo="/>'))).toEqual(["raster", "raster"]);
    expect(kindsOf(logo('<use href="https://example.com/icons.svg#a"/>'))).toEqual(["element", "externalReference"]);
    expect(kindsOf(logo('<use href="#local"/>'))).toEqual(["element", "externalReference"]);
    expect(kindsOf(logo("", `${namespace} viewBox="0 0 24 24" fill="url(#g)"`))).toEqual(["externalReference"]);
  });

  test("refuses markup outside the one-colour form", () => {
    expect(kindsOf(logo('<linearGradient id="g"/><foreignObject/>'))).toEqual(["element", "element"]);
    expect(kindsOf(`<!DOCTYPE svg [<!ENTITY x SYSTEM "file:///etc/passwd">]>${valid}`)).toContain("syntax");
    expect(kindsOf(logo('<path d="u&#114;l(https://e.com/x)"/>'))).toContain("syntax");
    expect(kindsOf(`<g ${namespace} viewBox="0 0 24 24"/>`)).toContain("root");
  });
});
