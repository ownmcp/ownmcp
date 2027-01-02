import type { RedactedText } from "@ownmcp.dev/core/redact";

const mebibyte = 1024 * 1024;

export const bodyLimits = { decoded: 8 * mebibyte, retained: mebibyte, held: 32 * mebibyte, entries: 8 * mebibyte, compared: 8 * mebibyte } as const;

type Withheld = "absent" | "overLimit" | "unsupported" | "invalid" | "unavailable" | "incomplete";

type Kind = "json" | "form" | "text" | "bytes";

export type ObservedBody = { readonly state: "complete" | "cut" | "outline"; readonly text: RedactedText } | { readonly state: Withheld };

export type HeldBody = { readonly state: "held"; readonly text: string } | { readonly state: Withheld };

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

export const textIn = (body: string, base64: boolean): string | undefined => {
  if (!base64) return body;
  try {
    const text = strict.decode(Buffer.from(body, "base64"));
    return text.includes("\0") ? undefined : text;
  } catch {
    return undefined;
  }
};
