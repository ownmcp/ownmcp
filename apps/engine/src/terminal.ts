import { Console, Effect } from "effect";

const steering = /(?![\t\n])\p{Cc}|\p{Bidi_Control}/gu;

const escaped = (part: unknown) => (typeof part === "string" ? part.replace(steering, (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`) : part);

export const escapingConsole = Effect.map(
  Console.Console,
  (held): Console.Console => ({
    ...held,
    log: (...parts: ReadonlyArray<unknown>) => held.log(...parts.map(escaped)),
    error: (...parts: ReadonlyArray<unknown>) => held.error(...parts.map(escaped)),
  }),
);
