import { Schema } from "effect";

export const BrandColor = Schema.String.check(Schema.isPattern(/^#[0-9A-Fa-f]{6}$/u)).annotate({ identifier: "BrandColor" });

export const logoFile = "icon.svg";
export const logoSizeLimit = 8192;

export type LogoIssueKind = "size" | "encoding" | "syntax" | "root" | "viewBox" | "script" | "raster" | "externalReference" | "element" | "colour";

export interface LogoIssue {
  readonly kind: LogoIssueKind;
  readonly detail: string;
}

const permitted = new Set(["svg", "g", "path", "circle", "ellipse", "rect", "line", "polyline", "polygon", "title", "desc", "defs", "symbol", "use"]);
const rasters = new Set(["image", "feImage"]);
const paints = new Set(["fill", "stroke", "color", "stop-color", "flood-color", "lighting-color"]);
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
  const colours = new Set<string>();
  const paint = (value: string) => {
    const colour = value.trim().toLowerCase();
    if (colour !== "none") colours.add(colour);
  };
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
    if (stack.length === 0) {
      if (rootSeen || name !== "svg") issue("root", "the file holds one svg root element");
      rootSeen = true;
    }
    if (name.toLowerCase() === "script") issue("script", "the file holds a script element");
    else if (rasters.has(name)) issue("raster", `the file holds a ${name} element`);
    else if (!permitted.has(name)) issue("element", `the element ${name} is outside the one-colour form`);
    for (const [, attributeName = "", double, single] of attributes.matchAll(attribute)) {
      const value = double ?? single ?? "";
      const lower = attributeName.toLowerCase();
      if (value.includes("&")) issue("syntax", `${attributeName} holds a character reference`);
      if (lower.startsWith("on")) issue("script", `${attributeName} is an event handler`);
      if (lower === "href" || lower.endsWith(":href")) reference(attributeName, value);
      for (const [, target = ""] of value.matchAll(/url\(\s*['"]?([^'")]*)/giu)) reference(`${attributeName} url()`, target);
      if (paints.has(lower)) paint(value);
      if (lower === "style") {
        for (const declaration of value.split(";")) {
          const [property = "", ...rest] = declaration.split(":");
          if (paints.has(property.trim().toLowerCase())) paint(rest.join(":"));
        }
      }
      if (name === "svg" && stack.length === 0 && attributeName === "viewBox" && value.trim().split(/[\s,]+/u).join(" ") !== "0 0 24 24") issue("viewBox", `the viewBox is ${value}`);
    }
    if (name === "svg" && stack.length === 0 && ![...attributes.matchAll(attribute)].some(([, attributeName]) => attributeName === "viewBox")) issue("viewBox", "the root declares no viewBox");
    if (selfClosing !== "/") stack.push(name);
  }
  if (!rootSeen) issue("root", "the file holds no svg root element");
  if (stack.length > 0) issue("syntax", `the element ${stack.at(-1)} is not closed`);
  if (colours.size > 1) issue("colour", `the file uses ${colours.size} colours: ${[...colours].join(", ")}`);
  return issues;
};
