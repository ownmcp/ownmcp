import { Effect, Redacted } from "effect";
import { isTyped, pipedLine, pipedWhole, typedValues } from "../src/typed-value.ts";

const [way, after, ...labels] = process.argv.slice(2);

const fields = labels.map((given) => ({ label: given.replace("*", ""), secret: given.startsWith("*") }));

const shown = Effect.gen(function* () {
  if (after === "after-input") yield* Effect.promise(() => Bun.stdin.text());
  if (way === "typed") return (yield* typedValues(fields))?.map(Redacted.value) ?? null;
  const piped = yield* way === "line" ? pipedLine : pipedWhole;
  return piped._tag === "Value" ? [Redacted.value(piped.value)] : piped._tag;
});

const typing = await Effect.runPromise(isTyped);
const exit = await Effect.runPromiseExit(shown);
console.log(`<${JSON.stringify({ typing, seen: exit._tag === "Success" ? exit.value : "interrupted" })}>`);
