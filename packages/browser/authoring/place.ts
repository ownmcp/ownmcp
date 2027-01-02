import type { Apart, Bare } from "./binding.ts";

export interface Part {
  readonly pieces: ReadonlyArray<string>;
  readonly isCut: boolean;
}

export interface Row {
  readonly parts: ReadonlyArray<Part>;
  readonly text: string;
  readonly links: ReadonlyArray<string>;
}

export interface Seen {
  readonly address: string;
  readonly role: string;
  readonly name: string;
  readonly regions: ReadonlyArray<string>;
  readonly dialogs: ReadonlyArray<string>;
  readonly headings: ReadonlyArray<string>;
  readonly row?: Row;
}

export interface Kept {
  readonly element: WeakRef<object>;
  readonly around?: WeakRef<object>;
  readonly seen: Seen;
  readonly others: ReadonlySet<string>;
}

export interface Told {
  readonly name: string;
  readonly regions: ReadonlyArray<string>;
  readonly dialogs: ReadonlyArray<string>;
  readonly headings: ReadonlyArray<string>;
  readonly row: string;
  readonly links: ReadonlyArray<string>;
}

export interface Lookalike {
  readonly node: object;
  readonly role: string;
  readonly name: string;
}

export type Places = (isLook: boolean) => {
  readonly alike: (wanted: ReadonlyArray<Lookalike>) => ReadonlyArray<ReadonlyArray<Lookalike>>;
  readonly kept: (group: ReadonlyArray<Lookalike>) => ReadonlyArray<Kept | undefined>;
  readonly here: (node: object) => Kept | undefined;
  readonly told: (kept: Kept) => Told;
  readonly isSame: (before: Kept, now: Seen, isWhole: boolean) => boolean;
  readonly holds: (before: Kept, isWhole: boolean) => boolean;
};

interface PlaceRoot {
  readonly host?: PlaceNode;
  readonly querySelectorAll: (selector: string) => Iterable<PlaceNode>;
  readonly getElementById: (id: string) => PlaceNode | null;
}

interface PlaceNode {
  readonly nodeType: number;
  readonly localName: string;
  readonly label?: string;
  readonly data?: string;
  readonly textContent: string | null;
  readonly isContentEditable?: boolean;
  readonly isConnected: boolean;
  readonly assignedSlot: PlaceNode | null;
  readonly parentElement: PlaceNode | null;
  readonly shadowRoot: (PlaceRoot & { readonly childNodes: Iterable<PlaceNode> }) | null;
  readonly childNodes: Iterable<PlaceNode>;
  readonly assignedNodes?: (options: object) => ReadonlyArray<PlaceNode>;
  readonly getAttribute: (name: string) => string | null;
  readonly getRootNode: () => PlaceRoot;
  readonly matches: (selector: string) => boolean;
  readonly checkVisibility: () => boolean;
  readonly previousSibling: PlaceNode | null;
  readonly nextSibling: PlaceNode | null;
  readonly querySelectorAll: (selector: string) => Iterable<PlaceNode>;
  readonly compareDocumentPosition: (other: PlaceNode) => number;
}

declare const document: PlaceRoot;
declare const location: { readonly href: string };
declare const getComputedStyle: (node: PlaceNode) => { readonly display: string; readonly visibility: string; readonly contentVisibility: string };

export function placesInPage(this: { readonly bare: Bare; readonly apart: Apart; readonly role: (node: PlaceNode) => string | null; readonly name: (node: PlaceNode) => string | null }, isLook: boolean): ReturnType<Places> {
  const room = isLook ? { characters: 200, links: 50, nodes: 500 } : { characters: 400, links: 100, nodes: 1000 };
  let left = 200_000;
  const plain = (text: string) => text.replace(/\s+/gu, " ").trim();
  const passing = /\d+(?::\d+)+(?:\s?[ap]\.?m\b\.?)?|\(\d[\d.,]*\+?\)|\d+\s?(?:%|(?:s|secs?|seconds?|m|mins?|minutes?|h|hrs?|hours?|d|days?|w|weeks?|mo|months?|y|years?)\b)/giu;
  const lasting = (text: string) => plain(text.replace(passing, ""));
  const above = (node: PlaceNode): PlaceNode | undefined => {
    const own = this.bare(node);
    return own.assignedSlot ?? own.parentElement ?? own.getRootNode().host;
  };
  const within = (node: PlaceNode) => {
    const outer: Array<PlaceNode> = [];
    for (let next = above(node); next !== undefined; next = above(next)) outer.push(next);
    return outer;
  };

  const roots: Array<PlaceRoot> = [document];
  for (const root of roots) for (const node of root.querySelectorAll("*")) if (this.bare(node).shadowRoot !== null) roots.push(this.bare(node).shadowRoot as PlaceRoot);
  const hosts = (node: PlaceNode): ReadonlyArray<PlaceNode> => {
    const { host } = this.bare(node).getRootNode();
    return host === undefined ? [node] : [...hosts(host), node];
  };
  const precedes = (one: PlaceNode, other: PlaceNode) => {
    const [first, second] = [hosts(one), hosts(other)];
    const at = first.findIndex((node, index) => node !== second[index]);
    const [before, after] = [first[at], second[at]];
    return before === undefined || (after !== undefined && (this.bare(before).compareDocumentPosition(after) & 4) !== 0);
  };
  const headings = roots.flatMap((root) => [...root.querySelectorAll("h1, h2, h3, h4, h5, h6, [role=heading]")].filter((heading) => heading.checkVisibility()));
  if (roots.length > 1) headings.sort((one, other) => (one === other ? 0 : precedes(one, other) ? -1 : 1));
  const levelOf = (heading: PlaceNode) => Number(heading.getAttribute("aria-level") ?? /^h([1-6])$/u.exec(heading.localName)?.[1] ?? 2);
  const chains = new Map<number, ReadonlyArray<PlaceNode>>();
  const headingsOver = (node: PlaceNode) => {
    let [from, to] = [0, headings.length];
    while (from < to) {
      const middle = (from + to) >> 1;
      const heading = headings[middle];
      if (heading !== undefined && precedes(heading, node)) from = middle + 1;
      else to = middle;
    }
    const known = chains.get(from);
    if (known !== undefined) return known;
    const chain: Array<PlaceNode> = [];
    let level = Infinity;
    for (const heading of headings.slice(0, from).reverse()) {
      if (levelOf(heading) >= level) continue;
      level = levelOf(heading);
      chain.push(heading);
      if (level <= 1) break;
    }
    chains.set(from, chain);
    return chain;
  };

  const whole = (node: PlaceNode) => plain(node.textContent ?? "");
  const roleOf = (node: PlaceNode) => this.role(node) ?? (this.bare(node).localName === "option" ? "option" : "");
  const nameOf = (node: PlaceNode) => plain(this.name(node) ?? this.bare(node).label ?? "");
  const besides = (row: PlaceNode, holdsOther: (sibling: PlaceNode) => boolean) => {
    const walked = (step: "previousSibling" | "nextSibling") => {
      const found: Array<PlaceNode> = [];
      let characters = 0;
      for (let next = this.bare(row)[step]; next !== null && characters < room.characters && found.length < room.links && !(next.nodeType === 1 && holdsOther(next)); next = this.bare(next)[step]) {
        if (next.nodeType !== 1 && next.nodeType !== 3) continue;
        found.push(next);
        characters += plain(this.bare(next).textContent ?? "").length;
      }
      return found;
    };
    return { before: walked("previousSibling"), after: walked("nextSibling") };
  };
  const isBoxed = (node: PlaceNode): boolean => {
    const own = this.bare(node);
    const { parentElement } = own;
    return own.checkVisibility() || (parentElement !== null && (own.localName === "option" || getComputedStyle(node).display === "contents") && isBoxed(parentElement));
  };
  const offers = (isApart: ReturnType<typeof this.apart>) => (node: PlaceNode) => !isApart(node) && getComputedStyle(node).visibility === "visible" && isBoxed(node);
  const holdsLookalike = (role: string, name: string) => {
    const isOffered = offers(this.apart());
    return (sibling: PlaceNode) => [sibling, ...this.bare(sibling).querySelectorAll("*")].some((node) => roleOf(node) === role && nameOf(node) === name && isOffered(node));
  };

  const shown = (...tops: ReadonlyArray<PlaceNode>) => {
    const [texts, links]: [Array<string>, Array<string>] = [[], []];
    let [characters, nodes] = [0, 0];
    const open: Array<{ readonly node: PlaceNode } | { text: string; readonly isSeen: boolean }> = tops.toReversed().map((top) => {
      const { parentElement } = top;
      return top.nodeType === 3 ? { text: top.data ?? "", isSeen: parentElement !== null && this.bare(parentElement).isContentEditable !== true && getComputedStyle(parentElement).visibility === "visible" } : { node: top };
    });
    for (let next = open.pop(); next !== undefined && nodes < 1000 && characters < 1000; next = open.pop()) {
      nodes += 1;
      if ("text" in next) {
        const text = plain(next.text);
        if (!next.isSeen || text === "" || text.length > 65_536) continue;
        texts.push(text);
        characters += text.length;
        continue;
      }
      const { node } = next;
      const own = this.bare(node);
      if (own.isContentEditable === true || own.matches("script, style, template, noscript, input, textarea, video, audio")) continue;
      const { display, visibility, contentVisibility } = getComputedStyle(node);
      if (display === "none" || contentVisibility === "hidden") continue;
      const link = own.getAttribute("href");
      if (visibility === "visible" && link !== null && link.length <= 65_536 && links.length < 50) links.push(link);
      const slotted = own.localName === "slot" ? (own.assignedNodes?.({ flatten: true }) ?? []) : [];
      const inner: typeof open = [];
      for (const child of slotted.length > 0 ? slotted : (own.shadowRoot ?? own).childNodes) {
        const last = inner.at(-1);
        if (child.nodeType === 1) inner.push({ node: child });
        if (child.nodeType !== 3) continue;
        if (last !== undefined && "text" in last) last.text += child.data ?? "";
        else inner.push({ text: child.data ?? "", isSeen: visibility === "visible" });
      }
      open.push(...inner.reverse());
    }
    return { text: texts.join(" "), links };
  };

  const labelOf = (node: PlaceNode, read: (labelling: PlaceNode) => string) => {
    const own = this.bare(node);
    const labels = (own.getAttribute("aria-labelledby") ?? "").split(/\s+/u).flatMap((id) => {
      const labelling = id === "" ? null : own.getRootNode().getElementById(id);
      return labelling === null ? [] : [read(labelling)];
    });
    return plain(labels.join(" ")) || plain(own.getAttribute("aria-label") ?? "");
  };
  const landmarks: Readonly<Record<string, string>> = { main: "main", nav: "navigation", aside: "complementary", section: "region", form: "form", search: "search", dialog: "dialog" };
  const around = (outer: ReadonlyArray<PlaceNode>, read: (labelling: PlaceNode) => string) => {
    const [regions, dialogs]: [Array<string>, Array<string>] = [[], []];
    for (const node of outer) {
      const own = this.bare(node);
      const kind = own.getAttribute("role")?.trim().toLowerCase() || landmarks[own.localName];
      if (kind === undefined) continue;
      const label = labelOf(node, read);
      if (kind === "dialog" || kind === "alertdialog") dialogs.push(plain(`${kind} ${label}`));
      else if (["main", "navigation", "complementary", "search"].includes(kind) || (label !== "" && ["region", "form", "group", "banner", "contentinfo", "tabpanel"].includes(kind))) regions.push(plain(`${kind} ${label}`));
    }
    return { regions, dialogs };
  };

  const rows = new Map<PlaceNode, Row | undefined>();
  const readPart = (from: ReadonlyArray<PlaceNode>) => {
    const [pieces, links, texts]: [Array<string>, Array<string>, Array<string>] = [[], [], []];
    let [characters, nodes] = [0, 0];
    const open = from.toReversed();
    for (let node = open.pop(); node !== undefined && nodes < room.nodes; node = open.pop()) {
      const own = this.bare(node);
      nodes += 1;
      if (own.nodeType === 3) {
        const text = plain(own.data ?? "");
        if (text === "" || characters >= room.characters) continue;
        texts.push(text);
        const piece = lasting(text).slice(0, room.characters - characters);
        if (piece !== "") pieces.push(piece);
        characters += text.length;
        continue;
      }
      if (["script", "style", "template"].includes(own.localName)) continue;
      const time = own.localName === "time" ? own.getAttribute("datetime") : null;
      for (const mark of [own.getAttribute("href"), own.getAttribute("data-id"), own.getAttribute("data-key"), time]) if (mark !== null && links.length < room.links) links.push(mark);
      const slotted = own.localName === "slot" ? (own.assignedNodes?.({ flatten: true }) ?? []) : [];
      const inner = [...(slotted.length > 0 ? slotted : (own.shadowRoot ?? own).childNodes)];
      const text = plain(inner.map((child) => (child.nodeType === 3 ? (child.data ?? "") : " ")).join(""));
      if (text !== "" && characters < room.characters) {
        texts.push(text);
        const piece = own.localName === "time" ? "" : lasting(text).slice(0, room.characters - characters);
        if (piece !== "") pieces.push(piece);
        characters += text.length;
      }
      for (const child of inner.reverse()) if (child.nodeType === 1) open.push(child);
    }
    left -= nodes;
    return { pieces, links, text: texts.join(" ").slice(0, 200), isCut: characters >= room.characters };
  };
  const isBare = (row: PlaceNode, node: PlaceNode) => row === node || readPart([row]).text === readPart([node]).text;
  const readRow = (row: PlaceNode, node: PlaceNode, holdsOther: (sibling: PlaceNode) => boolean): Row | undefined => {
    if (rows.has(row)) return rows.get(row);
    const { before, after } = isBare(row, node) ? besides(row, holdsOther) : { before: [], after: [] };
    const all = [readPart([row]), readPart(before), readPart(after)];
    const read = left < 0 ? undefined : { parts: all.map(({ pieces, isCut }) => ({ pieces, isCut })), text: all.map(({ text }) => text).join(" | "), links: all.flatMap(({ links }) => links) };
    rows.set(row, read);
    return read;
  };

  const seenAt = (node: PlaceNode, role: string, name: string, outer: ReadonlyArray<PlaceNode>, row: PlaceNode | undefined, holdsOther: (sibling: PlaceNode) => boolean): Seen | undefined => {
    const read = row === undefined ? undefined : readRow(row, node, holdsOther);
    if (row !== undefined && read === undefined) return undefined;
    return { address: location.href, role, name, ...around(outer, whole), headings: headingsOver(node).map(whole), ...(read === undefined ? {} : { row: read }) };
  };

  const taking = new Set(["button", "checkbox", "combobox", "link", "listbox", "menuitem", "menuitemcheckbox", "menuitemradio", "option", "radio", "searchbox", "slider", "spinbutton", "switch", "tab", "textbox", "treeitem"]);
  const plainTags = "div, span, p, ul, ol, li, dl, dt, dd, h1, h2, h3, h4, h5, h6, section, article, header, footer, main, nav, aside, table, thead, tbody, tr, td, th, b, i, em, strong, small, br, hr, label, img, picture, source, svg, path, g, use, script, style, link, meta";

  const alike: ReturnType<Places>["alike"] = (wanted) => {
    const keyOf = ({ role, name }: Pick<Lookalike, "role" | "name">) => `${role} ${name}`;
    const groups = new Map<string, Map<object, Lookalike>>();
    for (const one of wanted) groups.set(keyOf(one), (groups.get(keyOf(one)) ?? new Map<object, Lookalike>()).set(one.node, one));
    const roles = new Set(wanted.map(({ role }) => role));
    const isOffered = offers(this.apart());
    const asked = new Set(wanted.map(({ node }) => node));
    const isTaken = [...roles].every((role) => taking.has(role));
    for (const root of roots) {
      for (const node of root.querySelectorAll(isTaken ? `:not(:is(${plainTags}):not([role], [contenteditable]))` : "*")) {
        if (asked.has(node)) continue;
        const role = roleOf(node);
        if (role === "" || !roles.has(role)) continue;
        const one = { node, role, name: nameOf(node) };
        const group = groups.get(keyOf(one));
        if (group !== undefined && isOffered(node)) group.set(node, one);
      }
    }
    return [...groups.values()].map((group) => [...group.values()]);
  };

  const kept: ReturnType<Places>["kept"] = (group) => keptOf(group, group.length);

  const keptOf = (group: ReadonlyArray<Lookalike>, most: number) => {
    const all = group as ReadonlyArray<Lookalike & { readonly node: PlaceNode }>;
    const lines = all.map(({ node }) => within(node));
    const held = new Map<PlaceNode, number>();
    for (const [index, { node }] of all.entries()) for (const outer of [node, ...(lines[index] ?? [])]) held.set(outer, (held.get(outer) ?? 0) + 1);
    const found = all.slice(0, most).map(({ node, role, name }, index) => {
      const line = lines[index] ?? [];
      const row = all.length > 1 ? [node, ...line].filter((outer) => held.get(outer) === 1).at(-1) : undefined;
      return { node, row, seen: seenAt(node, role, name, line, row, (sibling) => held.has(sibling)) };
    });
    const others = new Set(found.flatMap(({ seen }) => (seen?.row === undefined ? [] : [seen.row.text])));
    return found.map(({ node, row, seen }) => (seen === undefined ? undefined : { element: new WeakRef(node), ...(row === undefined ? {} : { around: new WeakRef(row) }), seen, others }));
  };

  const here: ReturnType<Places>["here"] = (node) => keptOf(alike([{ node, role: roleOf(node as PlaceNode), name: nameOf(node as PlaceNode) }])[0] ?? [], 1)[0];

  const isSame: ReturnType<Places>["isSame"] = ({ seen: before, others }, now, isWhole) => {
    const areSame = (some: ReadonlyArray<string>, more: ReadonlyArray<string>) => some.length === more.length && some.every((text, index) => lasting(text) === lasting(more[index] ?? ""));
    if (before.address !== now.address || (isWhole && (before.role !== now.role || before.name !== now.name))) return false;
    if (!areSame(before.regions, now.regions) || !areSame(before.dialogs, now.dialogs) || !areSame(before.headings, now.headings)) return false;
    if (before.row === undefined || now.row === undefined) return before.row === now.row;
    const { parts, links, text } = now.row;
    const holdsPart = ({ pieces: wanted, isCut }: Part, index: number) => {
      let at = 0;
      for (const piece of parts[index]?.pieces ?? []) if (piece === wanted[at] || (isCut && at === wanted.length - 1 && piece.startsWith(wanted[at] ?? ""))) at += 1;
      return at === wanted.length;
    };
    return before.row.parts.every(holdsPart) && before.row.links.every((link) => links.includes(link)) && (text === before.row.text || !others.has(text));
  };

  const holds: ReturnType<Places>["holds"] = (before, isWhole) => {
    const node = before.element.deref() as PlaceNode | undefined;
    const row = before.around?.deref() as PlaceNode | undefined;
    if (node === undefined || !this.bare(node).isConnected) return false;
    const outer = within(node);
    if (before.around !== undefined && (row === undefined || (row !== node && !outer.includes(row)))) return false;
    const now = isWhole ? here(node)?.seen : seenAt(node, before.seen.role, before.seen.name, outer, row, holdsLookalike(before.seen.role, before.seen.name));
    return now !== undefined && isSame(before, now, isWhole);
  };

  const told: ReturnType<Places>["told"] = (kept) => {
    const node = kept.element.deref() as PlaceNode | undefined;
    if (node === undefined) return { name: "", regions: [], dialogs: [], headings: [], row: "", links: [] };
    const row = kept.around?.deref() as PlaceNode | undefined;
    const { before, after } = row !== undefined && isBare(row, node) ? besides(row, holdsLookalike(kept.seen.role, kept.seen.name)) : { before: [], after: [] };
    const { text, links } = row === undefined ? { text: "", links: [] } : shown(...before.toReversed(), row, ...after);
    const over = above(node);
    const isWritten = over !== undefined && this.bare(over).isContentEditable === true;
    return { name: isWritten ? "" : kept.seen.name, ...around(within(node), (labelling) => shown(labelling).text), headings: headingsOver(node).map((heading) => shown(heading).text).filter((heading) => heading !== ""), row: isWritten ? "" : text, links: isWritten ? [] : links };
  };

  return { alike, kept, here, told, isSame, holds };
}
