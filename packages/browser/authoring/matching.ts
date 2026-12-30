import { type Comparison, redact } from "@ownmcp.dev/core/redact";
import { Effect } from "effect";
import { credentialNames } from "./names.ts";
import { NoPicture } from "./no-picture.ts";
import type { Pause } from "./pause.ts";
import type { Copied } from "./snapshot.ts";

export interface Compared {
  readonly comparison: Comparison;
  readonly page: Copied;
}

const unavailable = new NoPicture({ reason: "comparison" });

const tooLong = new NoPicture({ reason: "size" });

export const mostCompared = 65_536;

const invisible = /[\s\p{Default_Ignorable_Code_Point}]+/gu;

export const withoutSpaces = (text: string) => text.replace(invisible, "");

export const changedIn = (name: string, copy: string): readonly [start: number, end: number] => {
  let [start, after] = [0, 0];
  while (start < name.length && name[start] === copy[start]) start += 1;
  while (after < Math.min(name.length, copy.length) - start && name.at(-1 - after) === copy.at(-1 - after)) after += 1;
  return [start, name.length - after];
};

export const makeMatching = ({ comparison, page }: Compared, pause: Pause) =>
  Effect.gen(function* () {
    if (comparison._tag === "Unavailable") return yield* unavailable;
    const known = new Map<string, string>();
    const overlapped = (texts: ReadonlyArray<string>) =>
      Effect.gen(function* () {
        const starts: Array<number> = [];
        let length = 0;
        for (const text of texts) {
          starts.push(length);
          length += text.length;
        }
        const ranges = yield* Effect.mapError(comparison.find(texts.join("")), () => unavailable);
        yield* pause;
        return ranges.flatMap(({ start, end }) => {
          let [low, high] = [0, starts.length];
          while (low < high) {
            const middle = (low + high) >> 1;
            if ((starts[middle] ?? 0) <= start) low = middle + 1;
            else high = middle;
          }
          const found = [];
          for (let at = low - 1; at < starts.length && (starts[at] ?? end) < end; at += 1) found.push(at);
          return found;
        });
      });
    const copyOf = (read: string) =>
      Effect.gen(function* () {
        const before = read === "" ? "" : known.get(read);
        if (before !== undefined) return before;
        if (read.length > mostCompared) return yield* tooLong;
        yield* pause;
        const copy = yield* page(read);
        if (copy === undefined) return yield* unavailable;
        known.set(read, copy);
        return copy;
      });
    return {
      copyOf,
      isMatch: (text: string) => {
        const read = text.replace(/\s+/gu, " ").trim();
        return Effect.map(copyOf(read), (copy) => copy !== read);
      },
      inNeighbours: (texts: ReadonlyArray<string>) => Effect.map(Effect.all([overlapped(texts), overlapped(texts.map(withoutSpaces))]), (found) => new Set(found.flat())),
      isSecretName: (name: string, value: string) =>
        Effect.gen(function* () {
          if (name === "") return false;
          const shown = value === "" ? "." : value;
          const copy = yield* Effect.mapError(redact({ [name]: shown }, comparison, credentialNames), () => unavailable);
          return JSON.stringify(copy) !== JSON.stringify({ [name]: shown });
        }),
    };
  });

export type Matching = Effect.Success<ReturnType<typeof makeMatching>>;
