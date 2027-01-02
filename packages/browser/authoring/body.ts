import type { RedactedText } from "@ownmcp.dev/core/redact";

const mebibyte = 1024 * 1024;

export const bodyLimits = { decoded: 8 * mebibyte, held: 32 * mebibyte, entries: 8 * mebibyte, compared: 8 * mebibyte } as const;

type Withheld = "absent" | "overLimit" | "unsupported" | "invalid" | "unavailable" | "incomplete";

type Kind = "json" | "form" | "text" | "bytes";

export type ObservedBody = { readonly state: "complete" | "cut" | "outline"; readonly text: RedactedText } | { readonly state: Withheld };

export type HeldBody = { readonly state: "held"; readonly text: string; readonly isPart?: true } | { readonly state: Withheld };

const essenceOf = (type: string) => (type.split(";")[0] ?? "").trim().toLowerCase();

export const kindOf = (type: string | undefined): Kind | undefined => {
  if (type === undefined) return "text";
  const essence = essenceOf(type);
  if (/^[\w.+-]+\/(?:[\w.-]+\+)*json(?:\+[\w.-]+)*$/u.test(essence)) return "json";
  if (essence === "application/octet-stream") return "bytes";
  if (essence === "application/x-www-form-urlencoded") return "form";
  if (/^text\/|^application\/(?:[\w.-]+\+)?xml$|^application\/(?:(?:x-)?javascript|ecmascript|graphql|(?:x-)?ndjson|json-seq|stream\+json)$/u.test(essence)) return "text";
  return undefined;
};

const strict = new TextDecoder("utf-8", { fatal: true });

const binary = /[\u0000-\u0008\u000b\u000e-\u001a\u001c-\u001f]/u;

export const isBinary = (text: string) => binary.test(text);

const wholeMessages = [
  [/^text\/event-stream$/u, /^.*(?:\r\n|\n|\r)(?:\r\n|\n|\r)/su],
  [/^application\/(?:(?:x-)?ndjson|json-seq|stream\+json)$/u, /^.*[\r\n]/su],
] as const;

const endsIn = (type: string | undefined) => wholeMessages.find(([essence]) => type !== undefined && essence.test(essenceOf(type)))?.[1];

export const hasMessages = (type: string | undefined): boolean => endsIn(type) !== undefined;

export const messagesIn = (bytes: Uint8Array, type: string | undefined): string | undefined => {
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes, { stream: true });
    return text.includes("\0") ? undefined : endsIn(type)?.exec(text)?.[0];
  } catch {
    return undefined;
  }
};

export const textOfBytes = (bytes: Uint8Array): string | undefined => {
  try {
    const text = strict.decode(bytes);
    return text.includes("\0") ? undefined : text;
  } catch {
    return undefined;
  }
};

export const textIn = (body: string, base64: boolean): string | undefined => (base64 ? textOfBytes(Buffer.from(body, "base64")) : body);
