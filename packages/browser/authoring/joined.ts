import { Effect } from "effect";
import type { Drawn, Laid } from "./drawn.ts";
import type { Pause } from "./pause.ts";

const inline = new Set(["", "contents", "inline"]);

const ignored = /\p{Default_Ignorable_Code_Point}+/gu;

export interface Joined {
  readonly text: string;
  readonly of: ReadonlyArray<number>;
}

interface Part {
  readonly laid: Laid;
  readonly shown: string;
  readonly written: string;
  readonly field: { readonly texts: ReadonlyArray<string> } | undefined;
}

const blocksIn = (drawn: Drawn) => {
  const displays = new Map(drawn.laid.flatMap((laid) => (laid.text === undefined ? [[laid.node, laid.style("display")] as const] : [])));
  return (from: number) => {
    let node = from;
    while (node >= 0 && inline.has(displays.get(node) ?? "") && drawn.attribute(node, "role") === undefined) node = drawn.parent(node);
    return node;
  };
};

const splitWords = (drawn: Drawn, parts: ReadonlyArray<Part>, textOf: (part: Part) => string, pause: Pause): Effect.Effect<ReadonlyArray<Joined>> =>
  Effect.gen(function* () {
    const blockOf = blocksIn(drawn);
    const joined: Array<Joined> = [];
    let [text, of, block]: [string, Array<number>, number] = ["", [], -1];
    const ends = () => {
      if (of.length > 1) joined.push({ text, of });
      [text, of] = ["", []];
    };
    for (const [index, part] of parts.entries()) {
      yield* pause;
      if (part.laid.text === undefined) ends();
      if (part.laid.text === undefined || part.laid.style("visibility") === "hidden") continue;
      const own = blockOf(part.laid.node);
      if (own !== block) ends();
      block = own;
      for (const [at, word] of textOf(part).replace(ignored, "").split(/\s+/u).entries()) {
        if (at > 0) ends();
        if (word === "") continue;
        text += word;
        of.push(index);
      }
    }
    ends();
    return joined;
  });

export const joinedTexts = (drawn: Drawn, parts: ReadonlyArray<Part>, pause: Pause): Effect.Effect<ReadonlyArray<Joined>> =>
  Effect.map(
    Effect.all([splitWords(drawn, parts, ({ shown }) => shown, pause), splitWords(drawn, parts, ({ laid, shown, written }) => (drawn.name(laid.node) === "::first-letter" ? "" : written || shown), pause)]),
    (joined) => joined.flat(),
  );
