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

export interface Together {
  readonly text: string;
  readonly parts: ReadonlyArray<{ readonly index: number; readonly start: number; readonly end: number }>;
}

const isUnread = (drawn: Drawn, node: number) => {
  const [hidden, editable] = [drawn.attribute(node, "aria-hidden"), drawn.attribute(node, "contenteditable")];
  return drawn.root(node) === "closed" || drawn.name(node) === "label" || drawn.attribute(node, "inert") !== undefined || hidden?.toLowerCase() === "true" || (editable !== undefined && editable.toLowerCase() !== "false");
};

export const textsUnread = (drawn: Drawn, parts: ReadonlyArray<Part>, isWhole: boolean, pause: Pause): Effect.Effect<ReadonlyArray<Together>> =>
  Effect.gen(function* () {
    const roots: Array<number | undefined> = [];
    for (let node = 0; node < drawn.names.length; node += 1) {
      yield* pause;
      roots.push(isWhole ? 0 : (roots[drawn.parent(node)] ?? (isUnread(drawn, node) ? node : undefined)));
    }
    const blockOf = blocksIn(drawn);
    const texts = new Map<number, { text: string; block: number; readonly parts: Array<Together["parts"][number]> }>();
    for (const [index, { laid, shown, field }] of parts.entries()) {
      yield* pause;
      const root = roots[laid.node];
      if (root === undefined || laid.style("visibility") === "hidden") continue;
      const block = blockOf(laid.node);
      const together = texts.get(root) ?? { text: "", block, parts: [] };
      texts.set(root, together);
      const read = `${together.block === block ? "" : " "}${(field === undefined ? shown : ` ${field.texts.join(" ")} `).replace(/\s+/gu, " ")}`;
      const start = together.text.length;
      together.text += together.text === "" || together.text.endsWith(" ") ? read.trimStart() : read;
      together.block = block;
      together.parts.push({ index, start, end: together.text.length });
    }
    return [...texts.values()];
  });

export const joinedTexts = (drawn: Drawn, parts: ReadonlyArray<Part>, pause: Pause): Effect.Effect<ReadonlyArray<Joined>> =>
  Effect.map(
    Effect.all([splitWords(drawn, parts, ({ shown }) => shown, pause), splitWords(drawn, parts, ({ laid, shown, written }) => (drawn.name(laid.node) === "::first-letter" ? "" : written || shown), pause)]),
    (joined) => joined.flat(),
  );
