import { Effect, Redacted } from "effect";
import { read } from "node:fs";
import tty from "node:tty";
import { oneLine } from "./terminal.ts";

export type AskedField = { readonly label: string; readonly secret: boolean };

type Values = ReadonlyArray<Redacted.Redacted<string>>;

const stdin = 0;

const mostBytes = 65_536;

const labelLength = 200;

const retriedAfter = 20;

const [endOfText, endOfInput, backspace, clearLine, escape, deletion] = ["\u0003", "\u0004", "\b", "\u0015", "\u001b", "\u007f"];

const isBreak = (character: string) => character === "\r" || character === "\n";

type Typing = { text: string[]; sequence: "none" | "started" | "open" };

const typed = (typing: Typing, character: string): "more" | "line" | "interrupted" | "ended" => {
  if (typing.sequence === "started") {
    typing.sequence = character === "[" || character === "O" ? "open" : "none";
    return "more";
  }
  if (typing.sequence === "open") {
    if (/[@-~]/u.test(character)) typing.sequence = "none";
    return "more";
  }
  if (isBreak(character)) return "line";
  if (character === endOfText) return "interrupted";
  if (character === endOfInput) return typing.text.length === 0 ? "ended" : "more";
  if (character === escape) typing.sequence = "started";
  else if (character === backspace || character === deletion) typing.text.pop();
  else if (character === clearLine) typing.text.length = 0;
  else if (!/\p{Cc}/u.test(character)) typing.text.push(character);
  return "more";
};

const keyboard = Effect.acquireRelease(
  Effect.sync(() => new tty.ReadStream(stdin)),
  (input) =>
    Effect.sync(() => {
      input.setRawMode(false);
      input.destroy();
    }),
);

const sayTo = (text: string) => Effect.sync(() => void process.stderr.write(text));

export const typedValues = (fields: ReadonlyArray<AskedField>): Effect.Effect<Values | undefined> =>
  Effect.scoped(
    Effect.gen(function* () {
      const input = yield* keyboard;
      const decoder = new TextDecoder();
      let waiting: string[] = [];
      let afterReturn = false;
      const more = Effect.callback<boolean>((resume) => {
        const settle = (arrived: boolean) => {
          input.off("data", onData).off("end", onEnd).off("error", onEnd).pause();
          resume(Effect.succeed(arrived));
        };
        const onData = (bytes: Uint8Array) => {
          waiting = [...decoder.decode(bytes, { stream: true })];
          settle(true);
        };
        const onEnd = () => settle(false);
        input.on("data", onData).on("end", onEnd).on("error", onEnd).resume();
        return Effect.sync(() => void input.off("data", onData).off("end", onEnd).off("error", onEnd).pause());
      });
      const lineOf = (typing: Typing): Effect.Effect<string | undefined> =>
        Effect.suspend(() => {
          for (let character = waiting.shift(); character !== undefined; character = waiting.shift()) {
            const second = afterReturn && character === "\n";
            afterReturn = character === "\r";
            if (second) continue;
            const now = typed(typing, character);
            if (now === "line") return Effect.succeed(typing.text.join(""));
            if (now === "interrupted") return Effect.interrupt;
            if (now === "ended") return Effect.undefined;
          }
          return Effect.flatMap(more, (arrived) => (arrived ? lineOf(typing) : Effect.undefined));
        });
      const values: Array<Redacted.Redacted<string>> = [];
      for (const { label, secret } of fields) {
        yield* Effect.sync(() => input.setRawMode(secret));
        yield* sayTo(`${oneLine(label, labelLength)}: `);
        const line = yield* lineOf({ text: [], sequence: "none" });
        if (secret || line === undefined) yield* sayTo("\n");
        if (line === undefined || line === "") return undefined;
        values.push(Redacted.make(line));
      }
      return values;
    }),
  );

const readFrom = (bytes: Uint8Array): Effect.Effect<number> =>
  Effect.callback<number | "later">((resume) => {
    read(stdin, bytes, 0, bytes.length, null, (error, count) => resume(Effect.succeed(error === null ? count : error.code === "EAGAIN" ? "later" : 0)));
  }).pipe(Effect.flatMap((count) => (count === "later" ? Effect.andThen(Effect.sleep(retriedAfter), readFrom(bytes)) : Effect.succeed(count))));

export type PipedValue = { readonly _tag: "Value"; readonly value: Redacted.Redacted<string> } | { readonly _tag: "None" } | { readonly _tag: "Unreadable" };

const pipedValue = (bytes: ReadonlyArray<number>): PipedValue => {
  if (bytes.length > mostBytes) return { _tag: "Unreadable" };
  try {
    const value = new TextDecoder("utf-8", { fatal: true }).decode(Uint8Array.from(bytes)).replace(/\r?\n$/u, "");
    return value === "" ? { _tag: "None" } : { _tag: "Value", value: Redacted.make(value) };
  } catch {
    return { _tag: "Unreadable" };
  }
};

const pipedUntil = (chunk: number, done: (last: number | undefined) => boolean): Effect.Effect<PipedValue> =>
  Effect.gen(function* () {
    const bytes: number[] = [];
    const buffer = new Uint8Array(chunk);
    while (bytes.length <= mostBytes) {
      const count = yield* readFrom(buffer);
      for (const byte of buffer.subarray(0, count)) bytes.push(byte);
      if (count === 0 || done(bytes.at(-1))) break;
    }
    return pipedValue(bytes);
  });

export const pipedLine = pipedUntil(1, (last) => last === 0x0a);

export const pipedWhole = pipedUntil(4_096, () => false);

export const isTyped = Effect.sync(() => tty.isatty(stdin));
