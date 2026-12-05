import { Schema } from "effect";

export const BrandColor = Schema.String.check(Schema.isPattern(/^#[0-9A-Fa-f]{6}$/u)).annotate({ identifier: "BrandColor" });

export const logoFile = "icon.svg";
export const logoSizeLimit = 8192;
export const svgNamespace = "http://www.w3.org/2000/svg";

export type LogoIssueKind = "size" | "encoding" | "syntax" | "root" | "viewBox" | "script" | "raster" | "externalReference" | "element" | "attribute" | "style" | "colour";

export interface LogoIssue {
  readonly kind: LogoIssueKind;
  readonly detail: string;
}

const permitted = new Set(["svg", "g", "path", "circle", "ellipse", "rect", "line", "polyline", "polygon", "title", "desc"]);
const rasters = new Set(["image", "feImage"]);
const shapeAttributes = new Set([
  "id",
  "role",
  "d",
  "x",
  "y",
  "width",
  "height",
  "cx",
  "cy",
  "r",
  "rx",
  "ry",
  "points",
  "x1",
  "y1",
  "x2",
  "y2",
  "transform",
  "fill-rule",
  "clip-rule",
  "stroke-width",
  "stroke-linecap",
  "stroke-linejoin",
  "stroke-miterlimit",
]);
const rootAttributes = new Set(["xmlns", "viewBox", "fill", "stroke"]);
const defaultFill = "black";
const xmlName = /^[A-Za-z_:][A-Za-z0-9._:-]*$/u;
const textReference = /&(?!(?:amp|lt|gt|quot|apos);)/u;
const declaration = /^<\?xml\s+version\s*=\s*(["'])1\.0\1(?:\s+encoding\s*=\s*(["'])[Uu][Tt][Ff]-8\2)?(?:\s+standalone\s*=\s*(["'])(?:yes|no)\3)?\s*\?>$/u;
const forbiddenCharacter = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/u;
const viewBoxNumber = String.raw`([+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)`;
const viewBoxSeparator = String.raw`(?:\s+|\s*,\s*)`;
const viewBoxSyntax = new RegExp(String.raw`^\s*${viewBoxNumber}${viewBoxSeparator}${viewBoxNumber}${viewBoxSeparator}${viewBoxNumber}${viewBoxSeparator}${viewBoxNumber}\s*$`, "u");
const markup = /<(?:!--[\s\S]*?--|\?xml\s[^?]*\?|\/([A-Za-z][\w.:-]*)\s*|([A-Za-z][\w.:-]*)((?:\s+[^\s=/>"']+\s*=\s*(?:"[^"<]*"|'[^'<]*'))*)\s*(\/?))>/y;
const attribute = /([^\s=/>"']+)\s*=\s*(?:"([^"<]*)"|'([^'<]*)')/g;

const isViewBox = (value: string) => {
  const numbers = viewBoxSyntax.exec(value)?.slice(1).map(Number);
  return numbers !== undefined && numbers.join(" ") === "0 0 24 24";
};

export const checkLogo = (bytes: Uint8Array): ReadonlyArray<LogoIssue> => {
  const issues: LogoIssue[] = [];
  const issue = (kind: LogoIssueKind, detail: string) => void issues.push({ kind, detail });
  if (bytes.length > logoSizeLimit) issue("size", `the file holds ${bytes.length} bytes, above the limit of ${logoSizeLimit}`);
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return [...issues, { kind: "encoding", detail: "the file is not UTF-8" }];
  }
  if (forbiddenCharacter.test(text)) issue("syntax", "the file holds a character outside XML character data");
  const reference = (name: string, value: string) => {
    const target = value.trim();
    if (/^javascript:/iu.test(target)) issue("script", `${name} runs script`);
    else if (/^data:/iu.test(target)) issue("raster", `${name} embeds data`);
    else issue("externalReference", `${name} refers to ${target}; the one-colour form holds no reference`);
  };
  const stack: string[] = [];
  let rootSeen = false;
  let index = 0;
  while (true) {
    const open = text.indexOf("<", index);
    const between = text.slice(index, open === -1 ? text.length : open);
    if (between.trim() !== "" && stack.length === 0) issue("syntax", "text stands outside the root element");
    if (textReference.test(between)) issue("syntax", "text holds & outside the five predefined entity references");
    if (open === -1) break;
    markup.lastIndex = open;
    const match = markup.exec(text);
    if (match === null) {
      issue("syntax", `the markup at offset ${open} is no element, comment or XML declaration`);
      break;
    }
    index = markup.lastIndex;
    const [, closing, name, attributes = "", selfClosing] = match;
    if (closing !== undefined) {
      if (stack.pop() !== closing) issue("syntax", `the closing tag ${closing} does not match`);
      continue;
    }
    if (name === undefined) {
      const token = match[0];
      if (token.startsWith("<?xml") && open !== 0) issue("syntax", "the XML declaration stands at the start of the file alone");
      else if (token.startsWith("<?xml") && !declaration.test(token)) issue("syntax", "the XML declaration names version 1.0 and at most the encoding UTF-8 and standalone yes or no");
      if (token.startsWith("<!--") && (token.slice(4, -3).includes("--") || token.slice(4, -3).endsWith("-"))) issue("syntax", "a comment holds -- or ends with -");
      continue;
    }
    const root = stack.length === 0;
    if (root) {
      if (rootSeen || name !== "svg") issue("root", "the file holds one svg root element");
      rootSeen = true;
    }
    if (name.toLowerCase() === "script") issue("script", "the file holds a script element");
    else if (name === "style") issue("style", "the one-colour form holds no style element");
    else if (rasters.has(name)) issue("raster", `the file holds a ${name} element`);
    else if (!permitted.has(name)) issue("element", `the element ${name} is outside the one-colour form`);
    const values = new Map<string, string>();
    for (const [, attributeName = "", double, single] of attributes.matchAll(attribute)) {
      const value = double ?? single ?? "";
      const lower = attributeName.toLowerCase();
      if (!xmlName.test(attributeName)) issue("syntax", `${attributeName} is no XML attribute name`);
      if (values.has(attributeName)) issue("syntax", `the attribute ${attributeName} appears twice`);
      values.set(attributeName, value);
      if (value.includes("&")) issue("syntax", `${attributeName} holds a character reference`);
      if (value.includes("\\")) issue("syntax", `${attributeName} holds a backslash escape`);
      if (lower.startsWith("on")) issue("script", `${attributeName} is an event handler`);
      else if (lower === "style") issue("style", "the one-colour form sets no style attribute; it sets fill and stroke on the root svg alone");
      else if (lower === "href" || lower.endsWith(":href")) reference(attributeName, value);
      else if (!(shapeAttributes.has(attributeName) || attributeName.startsWith("aria-") || (root && rootAttributes.has(attributeName)))) {
        issue("attribute", `${attributeName} on ${name} is outside the one-colour form; it allows geometry, transform, fill and stroke rules, id, role and aria-* on every element, and xmlns, viewBox, fill and stroke on the root`);
      }
      if (/url\(/iu.test(value)) issue("externalReference", `${attributeName} holds url(); the one-colour form holds no reference`);
    }
    if (root && name === "svg") {
      if (values.get("xmlns") !== svgNamespace) issue("root", `the root declares xmlns="${svgNamespace}"`);
      const viewBox = values.get("viewBox");
      if (viewBox === undefined) issue("viewBox", "the root declares no viewBox");
      else if (!isViewBox(viewBox)) issue("viewBox", `the viewBox ${viewBox} is not four numbers 0 0 24 24 separated by whitespace or one comma`);
      const colours = new Set([(values.get("fill") ?? defaultFill).trim(), (values.get("stroke") ?? "none").trim()].filter((colour) => colour !== "none"));
      if (colours.size > 1) issue("colour", `the root fill and stroke are none or one equal value; an absent fill is ${defaultFill}`);
    }
    if (selfClosing !== "/") stack.push(name);
  }
  if (!rootSeen) issue("root", "the file holds no svg root element");
  if (stack.length > 0) issue("syntax", `the element ${stack.at(-1)} is not closed`);
  return issues;
};
