import type { PageStructure } from "@ownmcp.dev/contracts/authoring";
import { type Credential, type Custodian, establish, type Established, memoryCustodian, redact, type RedactedJson, type RedactedText } from "@ownmcp.dev/core/redact";
import { Effect, Schema } from "effect";
import type { Apart, Bare, Given, World } from "./binding.ts";
import { markerOf, type Marks, withMarks } from "./marks.ts";
import { credentialNames } from "./names.ts";
import type { Kept, Lookalike, Places } from "./place.ts";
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
      fields: (fields: Readonly<Record<string, string>>, around: Readonly<Record<string, string>> = {}) => {
        const copies = Object.entries({ ...around, ...fields }).map(([name, value]) => [name, name in fields ? text(value) : Effect.map(text(value), shortened)] as const);
        return Effect.map(Effect.all(Object.fromEntries(copies)), (copied: Schema.Json) => copied as RedactedJson);
      },
      page,
    };
  });

export interface WalkLimits {
  readonly elements: number;
  readonly characters: number;
  readonly read: number;
}

export const structureLimits = { elements: 1500, name: 512, characters: 65_536, read: 262_144, dialog: 2000 } as const;

const shortened = (copy: string) => (copy.length > structureLimits.name ? `${copy.slice(0, structureLimits.name)}…` : copy);

const Read = Schema.Struct({ nodes: Schema.Array(Schema.Struct({ depth: Schema.Number, role: Schema.String, name: Schema.String, ref: Schema.optionalKey(Schema.Number) })), cut: Schema.Boolean, isDone: Schema.Boolean, isChanging: Schema.Boolean });

const Said = Schema.Array(Schema.Array(Schema.String));

interface Tree {
  readonly childNodes: Iterable<PageNode>;
  readonly querySelector: (selector: string) => PageNode | null;
}

interface PageNode {
  readonly nodeType: number;
  readonly data?: string;
  readonly localName: string;
  readonly label?: string;
  readonly shadowRoot: Tree | null;
  readonly childNodes: Iterable<PageNode>;
  readonly assignedNodes?: (options: object) => ReadonlyArray<PageNode>;
  readonly isContentEditable?: boolean;
  readonly matches: (selector: string) => boolean;
}

interface Walked {
  readonly depth: number;
  readonly role: string;
  readonly name: string;
  ref?: number;
}

interface Names {
  walk: {
    readonly nodes: Array<Walked>;
    readonly shown: Map<PageNode, ReadonlyArray<number>>;
    readonly open: Array<{ readonly node: PageNode; readonly depth: number; readonly said: string; readonly isShown: boolean; readonly above: ReadonlyArray<number> }>;
    left: number;
    cut: boolean;
  };
  hasChanged: boolean;
  lastFrame: number | null;
  readonly bare: Bare;
  readonly role: (node: PageNode) => string | null;
  readonly name: (node: PageNode) => string | null;
  readonly apart: Apart;
  readonly places: Places;
}

declare const performance: { readonly now: () => number };
declare const requestAnimationFrame: (next: () => void) => number;
declare const setTimeout: (next: () => void, after: number) => number;
declare const document: { readonly title: string; readonly body: PageNode | null; readonly visibilityState: string; readonly timeline: { readonly currentTime: number | null }; readonly querySelector: Tree["querySelector"] };
declare const getComputedStyle: (node: PageNode) => { readonly display: string; readonly visibility: string; readonly contentVisibility: string };

async function watchInPage(this: Names, within: number, firstWithin: number): Promise<boolean> {
  const until = performance.now() + within;
  const look = () => {
    this.lastFrame = document.timeline.currentTime;
    this.hasChanged ||= performance.now() > until || document.querySelector(":active-view-transition") !== null;
    if (!this.hasChanged) requestAnimationFrame(look);
  };
  this.hasChanged = false;
  if (document.visibilityState === "visible") await Promise.race([new Promise<void>(requestAnimationFrame), new Promise<void>((over) => setTimeout(over, firstWithin))]);
  look();
  return true;
}

function leaveInPage(this: Names): boolean {
  this.hasChanged = true;
  return true;
}

function readInPage(this: Names, limits: WalkLimits, within: number | null, isFirst: boolean): typeof Read.Type {
  const isKept = within !== null;
  const until = performance.now() + (within ?? Number.POSITIVE_INFINITY);
  if (isFirst) this.walk = { nodes: [], shown: new Map(), open: document.body === null ? [] : [{ node: document.body, depth: 1, said: "", isShown: true, above: [] }], left: limits.read, cut: false };
  const { walk } = this;
  const { nodes, shown, open } = walk;
  let isChanging = isKept && (this.hasChanged || (document.visibilityState === "visible" && this.lastFrame !== document.timeline.currentTime));
  const taking = new Set(["button", "checkbox", "combobox", "link", "listbox", "menuitem", "menuitemcheckbox", "menuitemradio", "option", "radio", "searchbox", "slider", "spinbutton", "switch", "tab", "textbox", "treeitem"]);
  const taken = new Map<object, Lookalike & { readonly at: number }>();
  const isApart = this.apart();
  const silent = new Set(["", "none", "generic"]);
  const plain = (text: string) => {
    if (text.length <= limits.characters) return text.replace(/\s+/gu, " ").trim();
    walk.cut = true;
    return "";
  };
  const show = (depth: number, role: string, name: string) => {
    walk.left -= role.length + name.length;
    if (nodes.length < limits.elements && walk.left >= 0) return nodes.push({ depth, role, name }) > 0;
    walk.cut = true;
    return false;
  };
  if (isFirst) show(0, "RootWebArea", plain(document.title));
  while (performance.now() < until) {
    const next = open.pop();
    if (next === undefined) break;
    const { node, depth, said, isShown, above } = next;
    const element = this.bare(node);
    const { nodeType, localName, data = "" } = element;
    if (nodeType === 3) {
      const text = plain(data);
      if (!isShown || (text === "" && data.length <= limits.characters)) continue;
      if (text !== said && !show(depth, "StaticText", text)) break;
      if (isKept) shown.set(node, text === said ? above : [...above, nodes.length - 1]);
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
    const inner = isNamed && isKept ? [...above, nodes.length - 1] : above;
    if (isKept && element.shadowRoot !== null) isChanging ||= element.shadowRoot.querySelector(":active-view-transition") !== null;
    if (isNamed && !isKept && (taking.has(role) || element.matches("a[href], button, summary, input, select, textarea, [contenteditable]"))) taken.set(node, { at: nodes.length - 1, node, role, name });
    if (contentVisibility === "hidden" || element.isContentEditable === true || element.matches("input, textarea, video, audio")) continue;
    const slotted = localName === "slot" ? element.assignedNodes?.({ flatten: true }) ?? [] : [];
    const all = [...(slotted.length > 0 ? slotted : (element.shadowRoot ?? element).childNodes)];
    const children = element.matches("details:not([open])") ? all.filter(({ localName: of }) => of === "summary").slice(0, 1) : all;
    for (const child of children.reverse()) open.push({ node: child, depth: isNamed ? depth + 1 : depth, said: name, isShown: isSeen && role !== null, above: inner });
  }
  if (!isKept) {
    const view = new Map<number, Kept>();
    const places = this.places(true);
    for (const group of places.alike([...taken.values()])) {
      for (const [index, kept] of places.kept(group).entries()) {
        const numbered = nodes[taken.get(group[index]?.node ?? {})?.at ?? -1];
        if (kept === undefined || numbered === undefined) continue;
        numbered.ref = view.size;
        view.set(numbered.ref, kept);
      }
    }
    Object.assign(globalThis, { seenByAuthor: view });
  }
  return { nodes: isKept ? [] : nodes, cut: walk.cut, isDone: open.length === 0, isChanging };
}

function namesInPage(this: Names, ...nodes: ReadonlyArray<PageNode>): typeof Said.Type {
  return nodes.map((node) => this.walk.shown.get(node)?.flatMap((index) => this.walk.nodes[index]?.name ?? []) ?? []);
}

const spaced = (text: string) => text.replace(/\s+/gu, " ").trim();

export interface ShownText extends Given {
  readonly text: string;
}

export const watched = (world: World, within: number, firstWithin: number) => Effect.acquireRelease(Effect.asVoid(world.ask(watchInPage, Schema.Boolean, [{ value: within }, { value: firstWithin }])), () => Effect.ignore(world.ask(leaveInPage, Schema.Boolean)));

export const walkOf = (world: World, limits: WalkLimits, within: number, isFirst: boolean) => Effect.andThen(isFirst ? world.named : Effect.void, world.ask(readInPage, Read, [{ value: limits }, { value: within }, { value: isFirst }]));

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

export type PageRead = typeof Read.Type & Pick<World, "context">;

export const readPage = (world: World) => Effect.map(Effect.andThen(world.named, world.ask(readInPage, Read, [{ value: structureLimits }, { value: null }, { value: true }])), (read): PageRead => ({ ...read, context: world.context }));

export interface View {
  readonly structure: PageStructure;
  readonly context: number;
  readonly refs: ReadonlyMap<string, number>;
}

export const structureOf = (read: PageRead, copied: Copied, numbered: () => string) =>
  Effect.gen(function* () {
    const elements: Array<PageStructure["elements"][number]> = [];
    const refs = new Map<string, number>();
    const seen = (cut: boolean): View => ({ structure: { elements, cut }, context: read.context, refs });
    let characters = 0;
    for (const { depth, role, name, ref } of read.nodes) {
      const copy = name === "" ? "" : yield* copied(name);
      if (copy === undefined) return undefined;
      const short = shortened(copy);
      characters += role.length + short.length;
      if (characters > structureLimits.characters) return seen(true);
      const shown = ref === undefined ? undefined : numbered();
      if (ref !== undefined && shown !== undefined) refs.set(shown, ref);
      elements.push({ depth, role, ...(short === "" ? {} : { name: short }), ...(shown === undefined ? {} : { ref: shown }) });
    }
    return seen(read.cut);
  });
