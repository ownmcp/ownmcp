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

const invisible = /[\s\p{Default_Ignorable_Code_Point}]+/gu;

export const makeMatching = ({ comparison, page }: Compared, pause: Pause) =>
  Effect.gen(function* () {
    if (comparison._tag === "Unavailable") return yield* unavailable;
    const known = new Map<string, boolean>();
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
    return {
      isMatch: (text: string) =>
        Effect.gen(function* () {
          const read = text.replace(/\s+/gu, " ").trim();
          const before = read === "" ? false : known.get(read);
          if (before !== undefined) return before;
          yield* pause;
          const copy = yield* page(read);
          if (copy === undefined) return yield* unavailable;
          known.set(read, copy !== read);
          return copy !== read;
        }),
      inNeighbours: (texts: ReadonlyArray<string>) => Effect.map(Effect.all([overlapped(texts), overlapped(texts.map((text) => text.replace(invisible, "")))]), (found) => new Set(found.flat())),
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
