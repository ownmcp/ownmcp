export type ViewRejection =
  | "script-element"
  | "event-handler"
  | "srcdoc"
  | "javascript-address"
  | "data-address"
  | "form-action"
  | "external-reference"
  | "unescaped-binding"
  | "attribute-binding"
  | "binding"
  | "element"
  | "attribute"
  | "attribute-value"
  | "markup"
  | "css-remote"
  | "css-function"
  | "css-at-rule"
  | "css-escape"
  | "css-markup";

export class ViewRejected extends Error {
  override readonly name = "ViewRejected";
  constructor(
    readonly reason: ViewRejection,
    detail: string,
  ) {
    super(`${reason}: ${detail}`);
  }
}

const reject = (reason: ViewRejection, detail: string): never => {
  throw new ViewRejected(reason, detail);
};

const elements = new Set([
  "main",
  "section",
  "article",
  "header",
  "footer",
  "div",
  "span",
  "p",
  "h1",
  "h2",
  "h3",
  "h4",
  "ul",
  "ol",
  "li",
  "dl",
  "dt",
  "dd",
  "strong",
  "em",
  "small",
  "b",
  "i",
  "br",
  "bdi",
  "img",
]);
const voidElements = new Set(["br", "img"]);
const globalAttributes = new Set(["class", "id", "lang", "dir", "title"]);
const imageAttributes = new Set(["alt", "src", "width", "height"]);
const addressAttributes = new Set(["src", "srcset", "href", "action", "formaction", "poster", "background", "cite", "data", "longdesc", "manifest", "ping", "xlink:href"]);
const directions = new Set(["ltr", "rtl", "auto"]);
const rasterImage = /^data:image\/(?:png|jpeg|gif|webp);base64,[a-z0-9+/]+={0,2}$/i;
const namedReferences = new Map([
  ["amp", "&"],
  ["lt", "<"],
  ["gt", ">"],
  ["quot", '"'],
  ["apos", "'"],
  ["nbsp", " "],
]);
const controlCharacter = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/u;
const reference = /&(?:([a-z]+)|#([0-9]{1,7})|#x([0-9a-f]{1,6}));/iy;
const tagName = /<(\/?)([a-z][a-z0-9]*)/iy;
const attributeName = /[^\s"'<>/=]+/y;
const binding = /\{\{\s*([a-z][a-z0-9_]*)\s*\}\}/iy;
const unescapedBinding = /\{\{\s*[{&]/y;

const scalarValue = (decimal: string | undefined, hexadecimal: string | undefined) => {
  const codePoint = decimal === undefined ? Number.parseInt(hexadecimal ?? "", 16) : Number.parseInt(decimal, 10);
  const valid = codePoint <= 0x10ffff && (codePoint < 0xd800 || codePoint > 0xdfff);
  const character = valid ? String.fromCodePoint(codePoint) : undefined;
  return character === undefined || controlCharacter.test(character) ? undefined : character;
};

const decodeReferences = (text: string, where: string) => {
  let decoded = "";
  let index = 0;
  while (index < text.length) {
    const ampersand = text.indexOf("&", index);
    if (ampersand < 0) return decoded + text.slice(index);
    decoded += text.slice(index, ampersand);
    reference.lastIndex = ampersand;
    const match = reference.exec(text);
    const [whole, name, decimal, hexadecimal] = match ?? [];
    const character = whole === undefined ? undefined : name !== undefined ? namedReferences.get(name.toLowerCase()) : scalarValue(decimal, hexadecimal);
    if (whole === undefined || character === undefined) return reject("markup", `${where}: "&" starts no character reference this grammar accepts`);
    decoded += character;
    index = ampersand + whole.length;
  }
  return decoded;
};

const escapeText = (text: string) => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

const escapeAttribute = (text: string) => escapeText(text).replaceAll('"', "&quot;");

const isWellFormedLanguage = (value: string) => {
  if (value === "") return true;
  try {
    return Intl.getCanonicalLocales(value).length === 1;
  } catch {
    return false;
  }
};

const addressRejection = (element: string, name: string, value: string): ViewRejection | undefined => {
  const address = [...value].filter((character) => character.charCodeAt(0) > 0x20).join("").toLowerCase();
  if (address.startsWith("javascript:") || address.startsWith("vbscript:")) return "javascript-address";
  if (!addressAttributes.has(name)) return undefined;
  if (element === "img" && name === "src" && rasterImage.test(value)) return undefined;
  return address.startsWith("data:") ? "data-address" : "external-reference";
};

type AttributeRule = (element: string, name: string, value: string) => readonly [ViewRejection, string] | undefined;

const attributeRules: readonly AttributeRule[] = [
  (_, __, value) => (value.includes("{{") || value.includes("}}") ? ["attribute-binding", "a binding fills text only, never an attribute"] : undefined),
  (_, name) => (name.startsWith("on") ? ["event-handler", "an inline event handler runs script"] : undefined),
  (_, name) => (name === "srcdoc" ? ["srcdoc", "srcdoc embeds a document"] : undefined),
  (_, name) => (name === "action" || name === "formaction" ? ["form-action", "a form action sends data"] : undefined),
  (element, name, value) => {
    const address = addressRejection(element, name, value);
    return address === undefined ? undefined : [address, `"${value}" is not an embedded raster image`];
  },
  (element, name) => (globalAttributes.has(name) || (element === "img" && imageAttributes.has(name)) ? undefined : ["attribute", "the attribute is outside the allowlist"]),
  (_, name, value) => (name === "dir" && !directions.has(value) ? ["attribute-value", `"${value}" is not ltr, rtl or auto`] : undefined),
  (_, name, value) => (name === "lang" && !isWellFormedLanguage(value) ? ["attribute-value", `"${value}" is no well-formed language tag`] : undefined),
  (_, name, value) => ((name === "width" || name === "height") && !/^[0-9]{1,5}$/.test(value) ? ["attribute-value", `"${value}" is no pixel count`] : undefined),
];

const checkAttributes = (element: string, attributes: ReadonlyMap<string, string>) => {
  for (const rule of attributeRules) {
    for (const [name, value] of attributes) {
      const [reason, detail] = rule(element, name, value) ?? [];
      if (reason !== undefined) reject(reason, `<${element} ${name}>: ${detail ?? ""}`);
    }
  }
};

export const isolateLanguage = (value: unknown) => {
  if (typeof value !== "string") return "";
  try {
    return Intl.getCanonicalLocales(value)[0] ?? "";
  } catch {
    return "";
  }
};

export const isolateDirection = (value: unknown): "ltr" | "rtl" | "auto" => (value === "ltr" || value === "rtl" ? value : "auto");

export type CompiledTemplate = { readonly html: string; readonly fields: readonly string[] };

const boundField = (field: string) => `<bdi data-field="${field}" lang="" dir="auto"></bdi>`;

export const compileTemplate = (template: string): CompiledTemplate => {
  if (controlCharacter.test(template)) reject("markup", "a template holds no control character other than tab, line feed and carriage return");
  let html = "";
  const fields: string[] = [];
  const open: string[] = [];
  let index = 0;
  const following = (mark: string) => {
    let found = -1;
    return () => {
      if (found < index) found = template.indexOf(mark, index);
      if (found < 0) found = template.length;
      return found;
    };
  };
  const tagAt = following("<");
  const bindingAt = following("{{");
  const textUntil = (end: number) => {
    const text = template.slice(index, end);
    if (text.includes("}}")) reject("binding", `"}}" closes no binding`);
    html += escapeText(decodeReferences(text, "text"));
    index = end;
  };
  while (index < template.length) {
    const nextBinding = bindingAt();
    textUntil(Math.min(tagAt(), nextBinding));
    if (index >= template.length) break;
    if (index === nextBinding) {
      unescapedBinding.lastIndex = index;
      if (unescapedBinding.test(template)) reject("unescaped-binding", `${template.slice(index, index + 12)}: every binding inserts its value as text`);
      binding.lastIndex = index;
      const [whole, field] = binding.exec(template) ?? [];
      if (whole === undefined || field === undefined) return reject("binding", `${template.slice(index, index + 12)}: a binding is {{ name }}`);
      html += boundField(field);
      fields.push(field);
      index += whole.length;
      continue;
    }
    tagName.lastIndex = index;
    const [tag, closing, rawName] = tagName.exec(template) ?? [];
    if (tag === undefined || rawName === undefined) return reject("markup", `${template.slice(index, index + 12)}: "<" starts no element of this grammar`);
    const name = rawName.toLowerCase();
    index += tag.length;
    if (closing === "/") {
      const end = /\s*>/y;
      end.lastIndex = index;
      if (!end.test(template)) reject("markup", `</${name}: a closing tag holds no attribute`);
      if (open.pop() !== name) reject("markup", `</${name}> closes no open <${name}>`);
      html += `</${name}>`;
      index = end.lastIndex;
      continue;
    }
    const attributes = new Map<string, string>();
    for (;;) {
      const space = /\s*/y;
      space.lastIndex = index;
      space.test(template);
      index = space.lastIndex;
      if (template.startsWith(">", index) || template.startsWith("/>", index)) {
        index += template.startsWith(">", index) ? 1 : 2;
        break;
      }
      attributeName.lastIndex = index;
      const [rawAttribute] = attributeName.exec(template) ?? [];
      if (rawAttribute === undefined) return reject("markup", `<${name}: the tag does not end`);
      const attribute = rawAttribute.toLowerCase();
      index += rawAttribute.length;
      if (!template.startsWith('="', index)) return reject("markup", `<${name} ${attribute}>: an attribute is name="value"`);
      const close = template.indexOf('"', index + 2);
      if (close < 0) return reject("markup", `<${name} ${attribute}>: the value does not end`);
      if (attributes.has(attribute)) reject("markup", `<${name} ${attribute}>: the attribute repeats`);
      attributes.set(attribute, decodeReferences(template.slice(index + 2, close), `<${name} ${attribute}>`));
      index = close + 1;
    }
    if (name === "script") reject("script-element", "<script>: the build injects the only script");
    checkAttributes(name, attributes);
    if (!elements.has(name)) reject("element", `<${name}>: the element is outside the allowlist`);
    html += `<${name}${[...attributes].map(([attribute, value]) => ` ${attribute}="${escapeAttribute(value)}"`).join("")}>`;
    if (!voidElements.has(name)) open.push(name);
  }
  if (open.length > 0) reject("markup", `<${open.join(">, <")}> stays open`);
  return { html, fields };
};

const cssFunctions = new Set(["var", "rgb", "rgba", "hsl", "hsla", "oklch", "oklab", "color-mix", "light-dark", "calc", "min", "max", "clamp", "minmax", "repeat", "translate", "rotate", "scale"]);
const cssRemoteFunctions = new Set(["url", "src", "image", "image-set", "-webkit-image-set", "cross-fade", "element"]);
const cssAtRules = new Set(["media", "supports"]);

export const checkStyleSheet = (css: string) => {
  if (css.includes("<")) reject("css-markup", 'a style sheet holds no "<"');
  if (css.includes("\\")) reject("css-escape", "a style sheet holds no escape");
  for (const [, rule = ""] of css.matchAll(/@([a-z-]*)/gi)) {
    const name = rule.toLowerCase();
    if (name === "import") reject("css-remote", "@import loads a remote style sheet");
    if (!cssAtRules.has(name)) reject("css-at-rule", `@${rule} is outside the allowlist`);
  }
  for (const [, call = ""] of css.matchAll(/(?<![a-z0-9_-])[0-9]*([a-z_-][a-z0-9_-]*)\(/gi)) {
    const name = call.toLowerCase();
    if (cssRemoteFunctions.has(name)) reject("css-remote", `${call}() names an address`);
    if (!cssFunctions.has(name)) reject("css-function", `${call}() is outside the allowlist`);
  }
};
