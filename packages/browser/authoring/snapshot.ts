import type { PageStructure } from "@ownmcp.dev/contracts/authoring";
import { type Credential, type Custodian, establish, type Established, memoryCustodian, redact, type RedactedJson, type RedactedText } from "@ownmcp.dev/core/redact";
import { Effect, Schema } from "effect";
import type { Apart, Bare, World } from "./binding.ts";
import { markerOf, type Marks, withMarks } from "./marks.ts";
import { credentialNames } from "./names.ts";
import { isProtectedText, protectedMark } from "./protected.ts";
import type { Taught } from "./taught.ts";

export type Copied = (text: string) => Effect.Effect<string | undefined>;

const own = "action";

const withheld = "[withheld]";

const comparing = (required: ReadonlyArray<string>, custodians: ReadonlyArray<Custodian>, known: ReadonlyArray<Credential> = []) => establish([own, ...required], [memoryCustodian(own, known), ...custodians]);

const empty: Effect.Effect<Established> = Effect.flatMap(comparing([], []), (comparison) => (comparison._tag === "Established" ? Effect.succeed(comparison) : Effect.die(new Error("A comparison without credentials is always established."))));

export interface Redaction {
  readonly required: ReadonlyArray<string>;
  readonly custodians: Effect.Effect<ReadonlyArray<Custodian>>;
  readonly marks: Marks;
  readonly taught: Taught;
}

export const makeRedacted = ({ required, custodians, marks, taught }: Redaction) =>
  Effect.gen(function* () {
    const learnt = taught.learnt();
    const comparison = yield* comparing(required, yield* custodians, learnt?.credentials);
    const marker = markerOf(marks, learnt?.isNamed ?? (() => false));
    const nothing = Effect.flatMap(empty, (bare) => Effect.orDie(redact(withheld, bare, credentialNames, marker)));
    const page: Copied = (text) => {
      if (comparison._tag === "Unavailable" || learnt === undefined) return Effect.succeed(undefined);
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

export const structureLimits = { elements: 1500, name: 512, characters: 65_536, read: 262_144 } as const;

const Read = Schema.Struct({ nodes: Schema.Array(Schema.Struct({ depth: Schema.Number, role: Schema.String, name: Schema.String })), cut: Schema.Boolean });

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

interface Names {
  readonly bare: Bare;
  readonly role: (node: PageNode) => string | null;
  readonly name: (node: PageNode) => string | null;
  readonly apart: Apart;
}

declare const document: { readonly title: string; readonly body: PageNode | null };
declare const getComputedStyle: (node: PageNode) => { readonly display: string; readonly visibility: string; readonly contentVisibility: string };

function readInPage(this: Names, limits: typeof structureLimits): typeof Read.Type {
  const nodes: Array<{ readonly depth: number; readonly role: string; readonly name: string }> = [];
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
  const open = document.body === null ? [] : [{ node: document.body, depth: 1, said: "", isShown: true }];
  for (let next = open.pop(); next !== undefined; next = open.pop()) {
    const { node, depth, said, isShown } = next;
    const element = this.bare(node);
    const { nodeType, localName, data = "" } = element;
    if (nodeType === 3) {
      const text = plain(data);
      if (!isShown || (text === "" && data.length <= limits.characters) || text === said) continue;
      if (show(depth, "StaticText", text)) continue;
      break;
    }
    if (nodeType !== 1) continue;
    const { display, visibility, contentVisibility } = getComputedStyle(node);
    if (localName !== "option" && display === "none") continue;
    const isSeen = (localName === "option" || visibility === "visible") && !isApart(node);
    const role = this.role(node) ?? (localName === "option" ? "option" : null);
    const isNamed = isSeen && role !== null && !silent.has(role);
    const name = isNamed ? plain(this.name(node) ?? element.label ?? "") : said;
    if (isNamed && !show(depth, role, name)) break;
    if (contentVisibility === "hidden" || element.isContentEditable === true || element.matches("input, textarea, video, audio")) continue;
    const slotted = localName === "slot" ? element.assignedNodes?.({ flatten: true }) ?? [] : [];
    const all = [...(slotted.length > 0 ? slotted : (element.shadowRoot ?? element).childNodes)];
    const children = element.matches("details:not([open])") ? all.filter(({ localName: of }) => of === "summary").slice(0, 1) : all;
    for (const child of children.reverse()) open.push({ node: child, depth: isNamed ? depth + 1 : depth, said: name, isShown: isSeen && role !== null });
  }
  return { nodes, cut };
}

export type PageRead = typeof Read.Type;

export const readPage = (world: World) => Effect.andThen(world.named, world.ask(readInPage, Read, [{ value: structureLimits }]));

export const structureOf = (read: PageRead, copied: Copied) =>
  Effect.gen(function* () {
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
