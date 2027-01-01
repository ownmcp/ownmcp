import { createHash } from "node:crypto";
import { alias, type Format } from "@ownmcp.dev/actions/clients";
import type { Schema } from "effect";

type Json = Schema.Json;

export type Invalid = "malformed" | "duplicate_key" | "unsupported_syntax";

export type Fingerprints = { readonly [name: string]: string };

export type Form = "plain" | "inline" | "extended" | "commented";

export type Room = "file" | "notes" | "braces" | "settings" | "servers";

export type Decoded = { readonly _tag: "Decoded"; readonly entry: Json | undefined; readonly others: Fingerprints; readonly noted: boolean; readonly form: Form; readonly room: Room } | { readonly _tag: "Invalid"; readonly reason: Invalid };

const isObject = (value: unknown): value is { readonly [key: string]: Json } => typeof value === "object" && value !== null && !Array.isArray(value);

const whitespace = /[\t\n\r ]/u;

const duplicateIn = (text: string) => {
  let at = 0;
  const skip = () => {
    while (at < text.length && whitespace.test(text.charAt(at))) at += 1;
  };
  const string = () => {
    const start = at;
    at += 1;
    while (text.charAt(at) !== '"') at += text.charAt(at) === "\\" ? 2 : 1;
    at += 1;
    return String(JSON.parse(text.slice(start, at)));
  };
  const value = (): boolean => {
    skip();
    const head = text.charAt(at);
    if (head === "{") {
      at += 1;
      const keys = new Set<string>();
      skip();
      if (text.charAt(at) === "}") {
        at += 1;
        return false;
      }
      for (;;) {
        skip();
        const key = string();
        if (keys.has(key)) return true;
        keys.add(key);
        skip();
        at += 1;
        if (value()) return true;
        skip();
        const next = text.charAt(at);
        at += 1;
        if (next === "}") return false;
      }
    }
    if (head === "[") {
      at += 1;
      skip();
      if (text.charAt(at) === "]") {
        at += 1;
        return false;
      }
      for (;;) {
        if (value()) return true;
        skip();
        const next = text.charAt(at);
        at += 1;
        if (next === "]") return false;
      }
    }
    if (head === '"') {
      string();
      return false;
    }
    while (at < text.length && !/[\t\n\r ,\]}]/u.test(text.charAt(at))) at += 1;
    return false;
  };
  return value();
};

const relaxed = (text: string) => {
  let out = "";
  let at = 0;
  while (at < text.length) {
    const head = text.charAt(at);
    if (head === '"') {
      const start = at;
      at += 1;
      while (at < text.length && text.charAt(at) !== '"') at += text.charAt(at) === "\\" ? 2 : 1;
      at += 1;
      out += text.slice(start, at);
    } else if (text.startsWith("//", at)) {
      while (at < text.length && text.charAt(at) !== "\n") at += 1;
    } else if (text.startsWith("/*", at)) {
      const end = text.indexOf("*/", at + 2);
      at = end === -1 ? text.length : end + 2;
    } else {
      out += head;
      at += 1;
    }
  }
  return out.replace(/,(\s*[\]}])/gu, "$1");
};

const parsedJson = (text: string): { readonly ok: true; readonly value: unknown } | { readonly ok: false } => {
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch {
    return { ok: false };
  }
};

const decodeJson = (text: string): { readonly _tag: "Value"; readonly value: unknown } | { readonly _tag: "Invalid"; readonly reason: Invalid } => {
  const strict = parsedJson(text);
  if (!strict.ok) return { _tag: "Invalid", reason: parsedJson(relaxed(text)).ok ? "unsupported_syntax" : "malformed" };
  return duplicateIn(text) ? { _tag: "Invalid", reason: "duplicate_key" } : { _tag: "Value", value: strict.value };
};

const decodeJsonc = (text: string): ReturnType<typeof decodeJson> => {
  if (parsedJson(text).ok) return decodeJson(text);
  const loose = relaxed(text);
  return decodeJson(loose.trim() === "" ? "{}" : loose);
};

const decoders = { json: decodeJson, jsonc: decodeJsonc, toml: (text: string) => decodeToml(text) };

const storable = (_: string, value: unknown) => (typeof value === "number" && !Number.isFinite(value) ? String(value) : value);

const decodeToml = (text: string): { readonly _tag: "Value"; readonly value: unknown } | { readonly _tag: "Invalid"; readonly reason: Invalid } => {
  try {
    return { _tag: "Value", value: JSON.parse(JSON.stringify(Bun.TOML.parse(text), storable)) };
  } catch (error) {
    return { _tag: "Invalid", reason: error instanceof Error && error.message.includes("Cannot redefine") ? "duplicate_key" : "malformed" };
  }
};

const isDefault = (name: string, value: Json) => (name === "env" && isObject(value) && Object.keys(value).length === 0) || (name === "enabled" && value === true) || (name === "disabled" && value === false);

const withoutDefaults = (entry: Json | undefined) => (isObject(entry) ? Object.fromEntries(Object.entries(entry).filter(([name, value]) => !isDefault(name, value))) : entry);

const noteAbove = new RegExp(`^[ \\t]*#[^\\n]*\\n\\s*\\[?[^\\n#=\\]]*(?<![\\w-])${alias}(?![\\w-])`, "mu");

const serversHeader = /^\s*\[\s*mcp_servers\s*[.\]]/u;

const serversKey = /^\s*["']?mcp_servers["']?\s*[.=]/u;

const ownHeader = new RegExp(`^\\[mcp_servers\\.${alias} ?\\]\\s*$`, "u");

const formOf = (text: string, servers: { readonly [name: string]: Json }): Form => {
  const lines = text.split(/\r?\n/u);
  if (lines.some((line) => serversKey.test(line)) || (Object.keys(servers).length > 0 && !lines.some((line) => serversHeader.test(line)))) return "inline";
  const entry = servers[alias];
  if (entry === undefined) return "plain";
  const start = lines.findIndex((line) => ownHeader.test(line));
  if (start === -1) return "inline";
  const next = lines.findIndex((line, at) => at > start && /^\s*\[/u.test(line));
  const below = lines.slice(start + 1, next === -1 ? undefined : next);
  const own = below.slice(0, below.findLastIndex((line) => !/^\s*(?:#|$)/u.test(line)) + 1);
  return (isObject(entry) && Object.values(entry).some(isObject)) || own.some((line) => line.includes("#")) ? "extended" : "plain";
};

const fingerprintsOf = (settings: { readonly [key: string]: Json }, prefix = ""): Fingerprints => Object.fromEntries(Object.entries(settings).map(([name, value]) => [`${prefix}${name}`, fingerprintOf(value)]));

export const entryIn = ({ key: [table] }: Format, settings: Json): Json | undefined => {
  const servers = isObject(settings) ? settings[table] : undefined;
  return isObject(servers) ? withoutDefaults(servers[alias]) : undefined;
};

const roomIn = (text: string, value: { readonly [key: string]: Json }, table: string): Room => {
  if (table in value) return "servers";
  if (Object.keys(value).length > 0) return "settings";
  const live = relaxed(text).trim();
  if (live === text.trim()) return "file";
  return live === "" ? "notes" : "braces";
};

export const decodeDocument = (format: Format, text: string): Decoded => {
  const decoded = decoders[format.format](text);
  if (decoded._tag === "Invalid") return decoded;
  if (!isObject(decoded.value)) return { _tag: "Invalid", reason: "malformed" };
  const [table] = format.key;
  const { [table]: servers = {}, ...settings } = decoded.value;
  if (!isObject(servers)) return { _tag: "Invalid", reason: "malformed" };
  const { [alias]: _, ...entries } = servers;
  return {
    _tag: "Decoded",
    entry: entryIn(format, decoded.value),
    others: { ...fingerprintsOf(entries, `${table}.`), ...(format.format === "json" ? {} : fingerprintsOf(settings)) },
    noted: format.format === "toml" && noteAbove.test(text),
    room: roomIn(text, decoded.value, table),
    form: format.format === "toml" ? formOf(text, servers) : text.trim() === "" || parsedJson(text).ok ? "plain" : "commented",
  };
};

export const decodeLoosely = (format: Format, text: string): Decoded => {
  const strict = decodeDocument(format, text);
  if (strict._tag === "Decoded" || format.format !== "json") return strict;
  const loose = relaxed(text);
  return decodeDocument(format, loose.trim() === "" ? "{}" : loose);
};

export const isSwitchedOff = (entry: Json | undefined) => isObject(entry) && (entry["enabled"] === false || entry["disabled"] === true);

export const commandOf = (entry: Json | undefined) => (isObject(entry) ? entry["command"] : undefined);

export const argumentsOf = (entry: Json | undefined, flags: ReadonlyArray<string>): ReadonlyArray<Json> => {
  const args: ReadonlyArray<Json> = isObject(entry) && Array.isArray(entry["args"]) ? entry["args"] : [];
  return args.flatMap((argument) => {
    const flag = typeof argument === "string" ? flags.find((name) => argument.startsWith(`${name}=`)) : undefined;
    return flag === undefined || typeof argument !== "string" ? [argument] : [flag, argument.slice(flag.length + 1)];
  });
};

export const argumentAfter = (entry: Json | undefined, flag: string) => {
  const args = argumentsOf(entry, [flag]);
  return args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined;
};

const canonical = (value: Json): Json => {
  if (Array.isArray(value)) return value.map(canonical);
  if (isObject(value)) return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonical(value[key] ?? null)]));
  return value;
};

export const fingerprintOf = (entry: Json) => createHash("sha256").update(JSON.stringify(canonical(entry))).digest("hex");

export const digestOf = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

const tomlString = (text: string) => JSON.stringify(text).replace(/\u007f/gu, "\\u007F");

const tomlValue = (value: Json): string => (Array.isArray(value) ? `[${value.map(tomlValue).join(", ")}]` : typeof value === "string" ? tomlString(value) : JSON.stringify(value));

export const argumentsText = (args: ReadonlyArray<string>) => `[${args.map((argument) => JSON.stringify(argument)).join(", ")}]\n`;

const memberText = (name: string, value: Json, more: boolean) => `${JSON.stringify(name)}: ${JSON.stringify(value, null, 2)}${more ? "," : ""}\n`;

export const serverText = ({ key: [, alias] }: Format, entry: { readonly [name: string]: Json }, more: boolean) => memberText(alias, entry, more);

export const serversText = ({ key: [table, alias] }: Format, entry: { readonly [name: string]: Json }, more: boolean) => memberText(table, { [alias]: entry }, more);

export const entryText = (format: Format, entry: { readonly [name: string]: Json }) => {
  const [table, alias] = format.key;
  if (format.format !== "toml") return `${JSON.stringify({ [table]: { [alias]: entry } }, null, 2)}\n`;
  return `[${table}.${alias}]\n${Object.entries(entry)
    .map(([name, value]) => `${name} = ${tomlValue(value)}`)
    .join("\n")}\n`;
};
