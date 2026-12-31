import type { PageStructure } from "@ownmcp.dev/contracts/authoring";
import { type Custodian, establish, type Established, memoryCustodian, redact, type RedactedJson, type RedactedText } from "@ownmcp.dev/core/redact";
import { Effect, Schema } from "effect";
import type { Apart, Bare, Given, World } from "./binding.ts";
import { markerOf, type Marks, withMarks } from "./marks.ts";
import { credentialNames } from "./names.ts";
import { isProtectedText, protectedMark } from "./protected.ts";

export type Copied = (text: string) => Effect.Effect<string | undefined>;

const own = "action";

const withheld = "[withheld]";

const comparing = (required: ReadonlyArray<string>, custodians: ReadonlyArray<Custodian>) => establish([own, ...required], [memoryCustodian(own, []), ...custodians]);

const empty: Effect.Effect<Established> = Effect.flatMap(comparing([], []), (comparison) => (comparison._tag === "Established" ? Effect.succeed(comparison) : Effect.die(new Error("A comparison without credentials is always established."))));

export interface Redaction {
  readonly required: ReadonlyArray<string>;
  readonly custodians: Effect.Effect<ReadonlyArray<Custodian>>;
  readonly marks: Marks;
}

export const makeRedacted = ({ required, custodians, marks }: Redaction) =>
  Effect.gen(function* () {
    const comparison = yield* comparing(required, yield* custodians);
    const marker = markerOf(marks, () => false);
    const nothing = Effect.flatMap(empty, (bare) => Effect.orDie(redact(withheld, bare, credentialNames, marker)));
    const page: Copied = (text) => {
      if (comparison._tag === "Unavailable") return Effect.succeed(undefined);
      if (isProtectedText(text)) return Effect.succeed(protectedMark);
      return Effect.match(redact(text, comparison, credentialNames, marker), { onFailure: () => undefined, onSuccess: (copy) => withMarks(copy, marks) });
    };
    const text = (written: string) => Effect.flatMap(page(written), (copy) => (copy === undefined ? nothing : Effect.succeed(copy as RedactedText)));
    return {
      text,
      fields: (fields: Readonly<Record<string, string>>) => Effect.map(Effect.all(Object.fromEntries(Object.entries(fields).map(([name, value]) => [name, text(value)]))), (copies: Schema.Json) => copies as RedactedJson),
      page,
    };
  });

export interface WalkLimits {
  readonly elements: number;
  readonly characters: number;
  readonly read: number;
}

export const structureLimits = { elements: 1500, name: 512, characters: 65_536, read: 262_144 } as const;

const Read = Schema.Struct({ nodes: Schema.Array(Schema.Struct({ depth: Schema.Number, role: Schema.String, name: Schema.String })), cut: Schema.Boolean });

const Said = Schema.Array(Schema.Array(Schema.String));

interface PageNode {
  readonly nodeType: number;
  readonly data?: string;
  readonly localName: string;
  readonly label?: string;
  readonly shadowRoot: { readonly childNodes: Iterable<PageNode> } | null;
  readonly childNodes: Iterable<PageNode>;
  readonly assignedNodes?: (options: object) => ReadonlyArray<PageNode>;
  readonly isContentEditable?: boolean;
  readonly matches: (selector: string) => boolean;
}

interface Walked {
  readonly depth: number;
  readonly role: string;
  readonly name: string;
}

interface Names {
  walked: ReadonlyArray<Walked>;
  shown: ReadonlyMap<PageNode, ReadonlyArray<number>>;
  readonly bare: Bare;
  readonly role: (node: PageNode) => string | null;
  readonly name: (node: PageNode) => string | null;
  readonly apart: Apart;
}

declare const document: { readonly title: string; readonly body: PageNode | null };
declare const getComputedStyle: (node: PageNode) => { readonly display: string; readonly visibility: string; readonly contentVisibility: string };

function readInPage(this: Names, limits: WalkLimits, isKept: boolean): typeof Read.Type {
  const nodes: Array<Walked> = [];
  const shown = new Map<PageNode, ReadonlyArray<number>>();
  let [left, cut]: [number, boolean] = [limits.read, false];
  const isApart = this.apart();
  const silent = new Set(["", "none", "generic"]);
  const plain = (text: string) => {
    if (text.length <= limits.characters) return text.replace(/\s+/gu, " ").trim();
    cut = true;
    return "";
  };
  const show = (depth: number, role: string, name: string) => {
    left -= role.length + name.length;
    if (nodes.length < limits.elements && left >= 0) return nodes.push({ depth, role, name }) > 0;
    cut = true;
    return false;
  };
  show(0, "RootWebArea", plain(document.title));
  const open = document.body === null ? [] : [{ node: document.body, depth: 1, said: "", isShown: true, above: Array<number>() }];
  for (let next = open.pop(); next !== undefined; next = open.pop()) {
    const { node, depth, said, isShown, above } = next;
    const element = this.bare(node);
    const { nodeType, localName, data = "" } = element;
    if (nodeType === 3) {
      const text = plain(data);
      if (!isShown || (text === "" && data.length <= limits.characters)) continue;
      if (text !== said && !show(depth, "StaticText", text)) break;
      shown.set(node, text === said ? above : [...above, nodes.length - 1]);
      continue;
    }
    if (nodeType !== 1) continue;
    const { display, visibility, contentVisibility } = getComputedStyle(node);
    if (localName !== "option" && display === "none") continue;
    const isSeen = (localName === "option" || visibility === "visible") && !isApart(node);
    const role = this.role(node) ?? (localName === "option" ? "option" : null);
    const isNamed = isSeen && role !== null && !silent.has(role);
    const name = isNamed ? plain(this.name(node) ?? element.label ?? "") : said;
    if (isNamed && !show(depth, role, name)) break;
    const inner = isNamed ? [...above, nodes.length - 1] : above;
    if (contentVisibility === "hidden" || element.isContentEditable === true || element.matches("input, textarea, video, audio")) continue;
    const slotted = localName === "slot" ? element.assignedNodes?.({ flatten: true }) ?? [] : [];
    const all = [...(slotted.length > 0 ? slotted : (element.shadowRoot ?? element).childNodes)];
    const children = element.matches("details:not([open])") ? all.filter(({ localName: of }) => of === "summary").slice(0, 1) : all;
    for (const child of children.reverse()) open.push({ node: child, depth: isNamed ? depth + 1 : depth, said: name, isShown: isSeen && role !== null, above: inner });
  }
  [this.walked, this.shown] = isKept ? [nodes, shown] : [[], new Map()];
  return { nodes: isKept ? [] : nodes, cut };
}

function namesInPage(this: Names, ...nodes: ReadonlyArray<PageNode>): typeof Said.Type {
  return nodes.map((node) => this.shown.get(node)?.flatMap((index) => this.walked[index]?.name ?? []) ?? []);
}

const spaced = (text: string) => text.replace(/\s+/gu, " ").trim();

export interface ShownText extends Given {
  readonly text: string;
}

export const walkOf = (world: World, limits: WalkLimits) => Effect.andThen(world.named, Effect.map(world.ask(readInPage, Read, [{ value: limits }, { value: true }]), ({ cut }) => cut));

export const areClear = <E>(world: World, texts: ReadonlyArray<ShownText>, isChanged: (text: string) => Effect.Effect<boolean, E>) =>
  Effect.gen(function* () {
    if (texts.length === 0) return [];
    const said = yield* world.ask(namesInPage, Said, texts.map(({ objectId }) => ({ objectId })));
    return yield* Effect.forEach(texts, ({ text }, at) =>
      Effect.gen(function* () {
        const names = said[at] ?? [];
        if (names.at(-1) !== spaced(text)) return false;
        for (const name of names) if (yield* isChanged(name)) return false;
        return true;
      }),
    );
  });

export const structureOf = (world: World, copied: Copied) =>
  Effect.gen(function* () {
    yield* world.named;
    const read = yield* world.ask(readInPage, Read, [{ value: structureLimits }, { value: false }]);
    const elements: Array<PageStructure["elements"][number]> = [];
    let characters = 0;
    for (const { depth, role, name } of read.nodes) {
      const copy = name === "" ? "" : yield* copied(name);
      if (copy === undefined) return undefined;
      const short = copy.length > structureLimits.name ? `${copy.slice(0, structureLimits.name)}…` : copy;
      characters += role.length + short.length;
      if (characters > structureLimits.characters) return { elements, cut: true } satisfies PageStructure as PageStructure;
      elements.push({ depth, role, ...(short === "" ? {} : { name: short }) });
    }
    return { elements, cut: read.cut } satisfies PageStructure as PageStructure;
  });
