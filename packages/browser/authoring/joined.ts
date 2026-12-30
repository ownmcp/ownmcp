import type { Drawn, Laid } from "./drawn.ts";

const namedTags = new Set(["a", "button", "caption", "dfn", "dt", "figcaption", "h1", "h2", "h3", "h4", "h5", "h6", "label", "legend", "rt", "summary", "td", "th"]);

const namedRoles = new Set([
  "button",
  "cell",
  "checkbox",
  "columnheader",
  "gridcell",
  "heading",
  "link",
  "math",
  "menuitem",
  "menuitemcheckbox",
  "menuitemradio",
  "option",
  "radio",
  "row",
  "rowheader",
  "switch",
  "tab",
  "term",
  "tooltip",
  "treeitem",
]);

const inline = new Set(["", "contents", "inline"]);

export interface Joined {
  readonly texts: ReadonlyArray<string>;
  readonly of: ReadonlyArray<number>;
}

interface Part {
  readonly laid: Laid;
  readonly shown: string;
  readonly written: string;
}

const namedIn = (drawn: Drawn): ReadonlySet<number> => {
  const nodes = drawn.names.map((_, node) => node);
  const labels = new Set(nodes.flatMap((node) => drawn.attribute(node, "aria-labelledby")?.split(/\s+/u) ?? []));
  const isGridRow = (node: number) => {
    if (drawn.name(node) !== "tr") return false;
    for (let above = drawn.parent(node); above >= 0; above = drawn.parent(above)) if (["grid", "treegrid"].includes(drawn.attribute(above, "role") ?? "")) return true;
    return false;
  };
  return new Set(
    nodes.filter((node) => {
      const roles = (drawn.attribute(node, "role") ?? "").toLowerCase().split(/\s+/u);
      return namedTags.has(drawn.name(node)) || roles.some((role) => namedRoles.has(role)) || labels.has(drawn.attribute(node, "id") ?? "") || isGridRow(node);
    }),
  );
};

const joinedNames = (drawn: Drawn, parts: ReadonlyArray<Part>): ReadonlyArray<Joined> => {
  const named = namedIn(drawn);
  const displays = new Map(drawn.laid.flatMap((laid) => (laid.text === undefined ? [[laid.node, laid.style("display")] as const] : [])));
  const blockOf = (from: number) => {
    let node = from;
    while (node >= 0 && inline.has(displays.get(node) ?? "")) node = drawn.parent(node);
    return node;
  };
  const isHeard = (from: number, name: number, { laid }: Part) => {
    if (laid.style("visibility") === "hidden") return false;
    for (let node = from; node > name; node = drawn.parent(node)) if (drawn.attribute(node, "aria-hidden")?.toLowerCase() === "true") return false;
    return true;
  };
  const inside = new Map<number, Array<number>>();
  for (const [index, { laid }] of parts.entries())
    for (let node = laid.node; node >= 0; node = drawn.parent(node)) {
      if (!named.has(node)) continue;
      const listed = inside.get(node) ?? [];
      inside.set(node, listed);
      listed.push(index);
    }
  return [...inside].flatMap(([name, of]) => {
    if (of.length < 2) return [];
    const heard = of.flatMap((index) => parts[index] ?? []).filter((part) => isHeard(part.laid.node, name, part));
    const blocks = heard.map(({ laid }) => blockOf(laid.node));
    const spaced = (textOf: (part: Part) => string) => heard.map((part, at) => `${at === 0 || blocks[at] === blocks[at - 1] ? "" : " "}${textOf(part)}`).join("");
    const whole = (textOf: (part: Part) => string) => heard.map(textOf).join("");
    const forms = [({ shown }: Part) => shown, ({ written, shown }: Part) => written || shown];
    return [{ texts: [...new Set(forms.flatMap((form) => [spaced(form), whole(form)]))], of }];
  });
};

const splitTexts = (drawn: Drawn, parts: ReadonlyArray<Part>): ReadonlyArray<Joined> =>
  parts.flatMap((part, index) => {
    const next = parts[index + 1];
    if (next === undefined || (drawn.name(part.laid.node) !== "::first-letter" && part.laid.node !== next.laid.node)) return [];
    return [{ texts: [part.shown + next.shown, next.written], of: [index, index + 1] }];
  });

export const joinedTexts = (drawn: Drawn, parts: ReadonlyArray<Part>): ReadonlyArray<Joined> => [...joinedNames(drawn, parts), ...splitTexts(drawn, parts)];
