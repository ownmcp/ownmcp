import { Console, Effect } from "effect";

const steering = /(?![\t\n])\p{Cc}|\p{Bidi_Control}/gu;

const written = (character: string) => `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`;

const escaped = (part: unknown) => (typeof part === "string" ? part.replace(steering, written) : part);

export const oneLine = (text: string, length: number) => {
  const line = text.replace(/[\p{Cc}\p{Zl}\p{Zp}]|\p{Bidi_Control}/gu, written);
  return line.length > length ? `${line.slice(0, length)}...` : line;
};

export const escapingConsole = Effect.map(
  Console.Console,
  (held): Console.Console => ({
    ...held,
    log: (...parts: ReadonlyArray<unknown>) => held.log(...parts.map(escaped)),
    error: (...parts: ReadonlyArray<unknown>) => held.error(...parts.map(escaped)),
  }),
);
