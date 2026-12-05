import { Schema } from "effect";

export const BrandColor = Schema.String.check(Schema.isPattern(/^#[0-9A-Fa-f]{6}$/u)).annotate({ identifier: "BrandColor" });

export const logoFile = "icon.svg";
export const logoSizeLimit = 8192;
export const svgNamespace = "http://www.w3.org/2000/svg";

export type LogoIssueKind = "size" | "encoding" | "syntax" | "root" | "viewBox" | "script" | "raster" | "externalReference" | "element" | "style" | "colour";

export interface LogoIssue {
  readonly kind: LogoIssueKind;
  readonly detail: string;
}

const permitted = new Set(["svg", "g", "path", "circle", "ellipse", "rect", "line", "polyline", "polygon", "title", "desc", "defs", "symbol", "use"]);
const rasters = new Set(["image", "feImage"]);
const paints = new Set(["fill", "stroke", "color", "stop-color", "flood-color", "lighting-color"]);
const rootPaints = new Set(["fill", "stroke"]);
const defaultFill = "black";
const markup = /<(?:!--[\s\S]*?--|\?xml\s[^?]*\?|\/([A-Za-z][\w.:-]*)\s*|([A-Za-z][\w.:-]*)((?:\s+[^\s=/>"']+\s*=\s*(?:"[^"<]*"|'[^'<]*'))*)\s*(\/?))>/y;
const attribute = /([^\s=/>"']+)\s*=\s*(?:"([^"<]*)"|'([^'<]*)')/g;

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
  const reference = (name: string, value: string) => {
    const target = value.trim();
    if (/^javascript:/iu.test(target)) issue("script", `${name} runs script`);
    else if (/^data:/iu.test(target)) issue("raster", `${name} embeds data`);
    else if (!target.startsWith("#")) issue("externalReference", `${name} refers to ${target}`);
  };
  const stack: string[] = [];
  let rootSeen = false;
  let index = 0;
  while (true) {
    const open = text.indexOf("<", index);
    const between = text.slice(index, open === -1 ? text.length : open);
    if (between.trim() !== "" && stack.length === 0) issue("syntax", "text stands outside the root element");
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
    if (name === undefined) continue;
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
      if (values.has(attributeName)) issue("syntax", `the attribute ${attributeName} appears twice`);
      values.set(attributeName, value);
      if (value.includes("&")) issue("syntax", `${attributeName} holds a character reference`);
      if (value.includes("\\")) issue("syntax", `${attributeName} holds a backslash escape`);
      if (lower.startsWith("on")) issue("script", `${attributeName} is an event handler`);
      if (lower === "style") issue("style", "the one-colour form sets no style attribute; it sets fill and stroke on the root svg alone");
      if (lower === "href" || lower.endsWith(":href")) reference(attributeName, value);
      for (const [, target = ""] of value.matchAll(/url\(\s*['"]?([^'")]*)/giu)) reference(`${attributeName} url()`, target);
      if (paints.has(lower) && value.trim() !== "none" && !(root && rootPaints.has(lower))) {
        issue("colour", `${attributeName} on ${name} is none; only fill and stroke of the root svg set the one colour`);
      }
    }
    if (root && name === "svg") {
      if (values.get("xmlns") !== svgNamespace) issue("root", `the root declares xmlns="${svgNamespace}"`);
      const viewBox = values.get("viewBox");
      if (viewBox === undefined) issue("viewBox", "the root declares no viewBox");
      else if (viewBox.trim().split(/[\s,]+/u).join(" ") !== "0 0 24 24") issue("viewBox", `the viewBox is ${viewBox}`);
      const colours = new Set([(values.get("fill") ?? defaultFill).trim(), (values.get("stroke") ?? "none").trim()].filter((colour) => colour !== "none"));
      if (colours.size > 1) issue("colour", `the root fill and stroke are none or one equal value; an absent fill is ${defaultFill}`);
    }
    if (selfClosing !== "/") stack.push(name);
  }
  if (!rootSeen) issue("root", "the file holds no svg root element");
  if (stack.length > 0) issue("syntax", `the element ${stack.at(-1)} is not closed`);
  return issues;
};
