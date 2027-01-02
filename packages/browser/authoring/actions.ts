import type { AuthorCause, AuthorKey, AuthorOutcome, AwaitedTarget, ScrollDirection } from "@ownmcp.dev/contracts/authoring";
import { Clock, Duration, Effect, Schema } from "effect";
import type { BrowserFailure } from "../errors.ts";
import type { Apart, Bare, Bound, Given, World } from "./binding.ts";
import { type Look, looks, type Watch } from "./listener.ts";
import type { Box, Path, Place, Press, Step } from "../pointer/path.ts";
import { middleOf, pixelAt } from "./path.ts";
import type { Kept, Places } from "./place.ts";

const navigationWithin = Duration.seconds(30);

const paintedWithin = Duration.seconds(5);

const looksBeforePress = 3;

const endsTried = 5;

const arrivedWithin = Duration.seconds(1);

const longestPath = 5_000;

const lateFrom = 250;

const turnedWithin = Duration.millis(200);

export interface Numbered {
  readonly at: number;
}

export type Wanted = AwaitedTarget | Numbered;

interface PageNode {
  readonly localName?: string;
  readonly parentNode: PageNode | null;
  readonly assignedSlot?: PageNode | null;
  readonly host?: PageNode;
  readonly element?: PageNode;
  readonly control?: PageNode | null;
  readonly matches?: (selector: string) => boolean;
  readonly defaultView?: PageWindow | null;
  readonly ownerDocument?: PageNode | null;
  readonly contentWindow?: object | null;
  readonly contentDocument?: PageRoot | null;
  readonly childNodes?: Iterable<PageText | PageElement>;
}

interface PageWindow {
  readonly frameElement: PageNode | null;
  readonly addEventListener: typeof addEventListener;
  readonly removeEventListener: typeof addEventListener;
}

interface PageText {
  readonly nodeType: number;
  readonly data: string;
  readonly assignedSlot: PageElement | null;
}

interface Boxed {
  readonly getClientRects: () => Iterable<Box>;
}

interface PageElement extends PageNode {
  readonly parentElement: PageElement | null;
  readonly checkVisibility: () => boolean;
  readonly closest: (selector: string) => PageElement | null;
  readonly localName: string;
  readonly shadowRoot: PageRoot | null;
  readonly attributes: Iterable<{ readonly value: string }>;
  readonly childNodes: Iterable<PageText | PageElement>;
  readonly nodeType: number;
  readonly assignedNodes?: (options: object) => ReadonlyArray<PageText | PageElement>;
  readonly getAttribute: (name: string) => string | null;
  readonly matches: (selector: string) => boolean;
  readonly getClientRects: Boxed["getClientRects"];
  readonly getBoundingClientRect: () => Box;
  readonly assignedSlot: PageElement | null;
  readonly getRootNode: () => { readonly host?: PageElement; readonly elementsFromPoint?: (x: number, y: number) => ReadonlyArray<PageNode> };
  readonly scrollIntoView: (options: object) => void;
  readonly scrollTo: (options: object) => void;
  readonly scrollTop: number;
  readonly scrollHeight: number;
  readonly clientHeight: number;
}

interface PageRoot {
  readonly activeElement: PageElement | null;
  readonly elementFromPoint: (x: number, y: number) => PageElement | null;
  readonly querySelectorAll: (selector: string) => Iterable<PageElement>;
  readonly childNodes: Iterable<PageText | PageElement>;
}

interface Pressing {
  readonly type: string;
  readonly isTrusted: boolean;
  readonly clientX: number;
  readonly clientY: number;
  readonly composedPath: () => ReadonlyArray<PageNode>;
  readonly preventDefault: () => void;
  readonly stopImmediatePropagation: () => void;
}

type Verdict = "none" | "begun" | "clicked" | "stopped" | "cut";

interface Held {
  readonly bare: Bare;
  readonly role: (element: PageElement) => string | null;
  readonly name: (element: PageElement) => string | null;
  readonly apart: Apart;
  readonly places: Places;
  kept?: Kept | undefined;
  landed?: PageNode;
  guard?: { readonly verdict: () => Verdict; readonly leaves: () => void };
  found?: PageElement | undefined;
  text?: PageText | undefined;
  boxed?: PageElement | undefined;
  called?: string | undefined;
  active?: PageElement;
  scroller?: PageElement;
}

declare const document: PageNode & PageRoot & { readonly scrollingElement: PageElement | null; readonly documentElement: PageElement; readonly visibilityState: string; readonly hasFocus: () => boolean; readonly createRange: () => Boxed & { readonly selectNodeContents: (text: PageText) => void } };
declare const getComputedStyle: (element: PageElement) => { readonly display: string; readonly visibility: string; readonly contentVisibility: string; readonly overflow: string; readonly overflowY: string };
declare const innerWidth: number;
declare const innerHeight: number;
declare const scrollX: number;
declare const scrollY: number;
declare const globalThis: Pick<PageWindow, "addEventListener" | "removeEventListener"> & { readonly seenByAuthor?: ReadonlyMap<number, Kept> };
declare const performance: { readonly now: () => number };
declare const addEventListener: (type: string, hear: (event: Pressing) => void, options: { readonly capture: true }) => void;
declare const removeEventListener: typeof addEventListener;
declare const requestAnimationFrame: (work: () => void) => void;

function findInPage(this: Held, target: Wanted): number {
  if ("at" in target) {
    this.kept = globalThis.seenByAuthor?.get(target.at);
    this.found = this.kept?.element.deref() as PageElement | undefined;
    this.called = this.kept?.seen.name === "" ? undefined : this.kept?.seen.name;
    return this.found === undefined ? 0 : 1;
  }
  const plain = (text: string) => text.replace(/\s+/gu, " ").trim();
  const found: Array<PageElement> = [];
  this.text = undefined;
  this.called = undefined;
  if (target.selector !== undefined) {
    try {
      for (const element of document.querySelectorAll(target.selector)) found.push(element);
    } catch {
      return 0;
    }
  } else {
    const name = plain(target.name);
    this.called = name;
    const isBoxed = (element: PageElement): boolean => {
      const { parentElement } = this.bare(element);
      return this.bare(element).checkVisibility() || (parentElement !== null && getComputedStyle(element).display === "contents" && isBoxed(parentElement));
    };
    const isApart = this.apart();
    const isSeen = (element: PageElement) => {
      const { visibility, contentVisibility } = getComputedStyle(element);
      return visibility === "visible" && contentVisibility !== "hidden" && isBoxed(element) && this.bare(element).closest("video, audio, textarea") === null;
    };
    const holds = (element: PageElement) => {
      if (target.role !== "StaticText") return this.role(element) === target.role && plain(this.name(element) ?? "") === name && !isApart(element);
      const text = [...this.bare(element).childNodes].find((node): node is PageText => "data" in node && node.nodeType === 3 && plain(node.data) === name);
      if (text === undefined || this.role(element) === null || !isSeen(element) || isApart(element)) return false;
      this.text = text;
      return true;
    };
    const roots: Array<PageRoot> = [document];
    for (const root of roots) {
      for (const element of root.querySelectorAll("*")) {
        const { shadowRoot } = this.bare(element);
        if (shadowRoot !== null) roots.push(shadowRoot);
        if (holds(element)) found.push(element);
      }
    }
  }
  this.found = found[0];
  return found.length;
}

function placeInPage(this: Held, isWhole: boolean) {
  const { found, kept } = this;
  if (found === undefined) return null;
  const plain = (text: string | null) => (text ?? "").replace(/\s+/gu, " ").trim();
  const places = this.places(kept === undefined);
  if (kept === undefined) this.kept = places.here(found);
  else if (kept.element.deref() !== found) {
    const other = places.here(found);
    if (other === undefined || !places.isSame(kept, other.seen, isWhole)) return null;
    this.kept = { ...other, seen: kept.seen, others: kept.others };
  } else if (!places.holds(kept, isWhole)) return null;
  if (this.kept === undefined) return null;
  const { role } = this.kept.seen;
  const { name, regions, dialogs, headings, row, links } = places.told(this.kept);
  const own = this.bare(found);
  const marks = ["id", "data-testid", "name", "type"].flatMap((mark) => {
    const value = own.getAttribute(mark);
    return value === null || value === "" ? [] : [`[${mark}=${JSON.stringify(value)}]`];
  });
  const around = { role, name, selector: `${own.localName}${marks.join("")}`, region: regions.join(" / "), dialog: dialogs.join(" / "), heading: headings.join(" / "), row, links: links.map((link) => link.replace(/[?#].*$/u, "")).join(" ") };
  return Object.fromEntries(Object.entries(around).filter(([, text]) => text !== ""));
}

const passwordField = ":is(input[type=password i], [autocomplete~=current-password i], [autocomplete~=new-password i])";

function fieldInPage(this: Held, password: string) {
  const takesText = ":read-write:not([type=date], [type=time], [type=datetime-local], [type=month], [type=week], [aria-disabled=true], [aria-readonly=true])";
  const found = this.found === undefined ? undefined : this.bare(this.found);
  return { role: found?.getAttribute("role")?.slice(0, 64) ?? "textbox", isEditable: found?.matches(takesText) === true, isPassword: found?.matches(password) === true };
}

function areaInPage(this: Held) {
  let place: "hidden" | "outside" = "hidden";
  const drawn = (boxed: Boxed) => [...boxed.getClientRects()].filter(({ width, height }) => width * height >= 1);
  const boxesOfText = (element: PageElement, text: PageText) => {
    const range = document.createRange();
    range.selectNodeContents(text);
    return drawn(range).map((box) => ({ element, box }));
  };
  const boxesOf = (element: PageElement): ReadonlyArray<{ readonly element: PageElement; readonly box: Box }> => {
    const own = this.bare(element);
    const boxes = drawn(own).map((box) => ({ element, box }));
    if (boxes.length > 0) return boxes;
    const slotted = own.localName === "slot" ? (own.assignedNodes?.({ flatten: true }) ?? []) : [];
    return [...(slotted.length > 0 ? slotted : (own.shadowRoot ?? own).childNodes)].flatMap((node) => (node.nodeType === 1 ? boxesOf(node as PageElement) : node.nodeType === 3 ? boxesOfText(element, node as PageText) : []));
  };
  const shown = (box: Box) => {
    let { left, top, width, height } = box;
    for (let element = this.text === undefined ? undefined : this.found; element !== undefined; ) {
      const own: PageElement = this.bare(element);
      if (getComputedStyle(element).overflow !== "visible") {
        const cut = own.getBoundingClientRect();
        const [right, bottom] = [Math.min(left + width, cut.left + cut.width), Math.min(top + height, cut.top + cut.height)];
        [left, top] = [Math.max(left, cut.left), Math.max(top, cut.top)];
        [width, height] = [right - left, bottom - top];
        if (width < 1 || height < 1) return box;
      }
      element = own.assignedSlot ?? own.parentElement ?? own.getRootNode().host;
    }
    return { left, top, width, height };
  };
  this.boxed = undefined;
  for (const { element, box } of this.found === undefined ? [] : this.text === undefined ? boxesOf(this.found) : boxesOfText(this.found, this.text)) {
    this.boxed ??= element;
    const { left, top, width, height } = shown(box);
    const [x, y] = [Math.round(left + width / 2), Math.round(top + height / 2)];
    if (x >= 0 && y >= 0 && x < innerWidth && y < innerHeight) {
      const [fromLeft, fromTop] = [Math.max(0, left), Math.max(0, top)];
      const seen = { left: fromLeft, top: fromTop, width: Math.min(innerWidth, left + width) - fromLeft, height: Math.min(innerHeight, top + height) - fromTop };
      return { box: seen, view: { width: innerWidth, height: innerHeight }, left: Math.round(scrollX), top: Math.round(scrollY) };
    }
    place = "outside";
  }
  return place;
}

function hitInPage(this: Held, node: PageNode, x?: number, y?: number) {
  const hit = this.bare(node).element ?? node;
  this.landed = hit;
  const { contentWindow, contentDocument, localName } = this.bare(hit);
  if ((contentWindow != null && contentDocument === null) || localName === "embed" || localName === "fencedframe") return "foreign";
  const takesClicks = "a[href], button, details, input, label, select, textarea, audio[controls], video[controls]";
  if (this.text !== undefined) return hit === this.found ? "target" : "other";
  const slotted = [...(this.bare(hit).childNodes ?? [])].find(({ nodeType, assignedSlot }) => nodeType === 3 && assignedSlot !== null);
  const acts = new Set(["button", "link", "listbox", "menuitem", "menuitemcheckbox", "menuitemradio", "option", "tab", "treeitem"]);
  const takesValue = new Set(["checkbox", "combobox", "radio", "searchbox", "slider", "spinbutton", "switch", "textbox"]);
  const holdsField = new Set([...takesValue, "cell", "gridcell", "menuitemcheckbox", "menuitemradio", "option"]);
  const isAnother = (element: PageElement) => {
    const role = this.role(element) ?? "";
    if (this.called === undefined || this.found === undefined || !(acts.has(role) || takesValue.has(role))) return false;
    const name = (this.name(element) ?? "").replace(/\s+/gu, " ").trim();
    if (name !== "") return name !== this.called;
    return acts.has(role) ? this.bare(element).getRootNode().host !== this.found : !holdsField.has(this.role(this.found) ?? "");
  };
  const isTaken = () => {
    if (x === undefined || y === undefined || hit === this.found) return true;
    const root = (this.bare(hit) as PageElement).getRootNode();
    return this.bare(hit).ownerDocument === document && this.bare(root).elementsFromPoint?.(x, y).includes(hit) === true;
  };
  let isPassedOn = true;
  for (let node: PageNode | null = slotted?.assignedSlot ?? hit; node !== null; ) {
    const element: PageNode = this.bare(node);
    const { control, assignedSlot, parentNode, host, defaultView } = element;
    if (node === this.found || (isPassedOn && control != null && control === this.found)) return isTaken() ? "target" : "beside";
    if (element.matches !== undefined && isAnother(node as PageElement)) return "other";
    if (element.matches?.(takesClicks) === true) isPassedOn = false;
    node = assignedSlot ?? parentNode ?? host ?? defaultView?.frameElement ?? null;
  }
  return "other";
}

function focusInPage(this: Held, password: string, root: PageRoot = document) {
  for (let active = root.activeElement; active !== null; ) {
    const { contentWindow, contentDocument, localName, shadowRoot, attributes }: PageElement = this.bare(active);
    if ((contentWindow != null && contentDocument === null) || localName === "embed" || localName === "fencedframe") return "foreign";
    const inner: PageElement | null = (shadowRoot ?? contentDocument)?.activeElement ?? null;
    if (inner === null) {
      this.active = active;
      let size = 0;
      for (const { value } of attributes) size += value.length;
      if (size > 1_000_000) return "foreign";
      return this.bare(active).matches(password) ? "password" : "own";
    }
    active = inner;
  }
  return "nowhere";
}

function scrollInPage(this: Held) {
  const shown = this.boxed ?? this.found;
  if (shown !== undefined) this.bare(shown).scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
  return true;
}

function scrollerInPage(this: Held, direction: ScrollDirection, turns: boolean) {
  const page = document.scrollingElement ?? document.documentElement;
  const middle = (root: PageRoot): PageElement | undefined => {
    const hit = root.elementFromPoint(innerWidth / 2, innerHeight / 2);
    if (hit === null) return undefined;
    const { shadowRoot } = this.bare(hit);
    return shadowRoot === null || shadowRoot === root ? hit : (middle(shadowRoot) ?? hit);
  };
  const scrolls = (element: PageElement) => {
    const { scrollHeight, clientHeight } = this.bare(element);
    return element !== page && scrollHeight > clientHeight + 1 && /auto|scroll/u.test(getComputedStyle(element).overflowY);
  };
  const scrollerOf = (element: PageElement | undefined): PageElement => {
    for (let outer = element; outer !== undefined; ) {
      if (scrolls(outer)) return outer;
      const own: PageElement = this.bare(outer);
      outer = own.assignedSlot ?? own.parentElement ?? own.getRootNode().host;
    }
    return page;
  };
  this.scroller ??= scrollerOf(this.found ?? middle(document));
  const scroller = this.bare(this.scroller);
  const isPage = this.scroller === page;
  if (!isPage) scroller.scrollIntoView({ block: "nearest", behavior: "instant" });
  const placed = isPage ? { left: 0, top: 0, width: innerWidth, height: innerHeight } : scroller.getBoundingClientRect();
  const [left, top] = [Math.max(0, placed.left), Math.max(0, placed.top)];
  const [width, height] = [Math.min(innerWidth, placed.left + placed.width) - left, Math.min(innerHeight, placed.top + placed.height) - top];
  const by = direction === "down" ? height : -height;
  if (turns) scroller.scrollTo({ top: scroller.scrollTop + by, behavior: "instant" });
  const isAtEnd = direction === "down" ? scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 2 : scroller.scrollTop <= 1;
  return { box: { left, top, width, height }, view: { width: innerWidth, height: innerHeight }, left: Math.round(scrollX), top: Math.round(scrollY), by: width < 1 || height < 1 ? 0 : Math.round(by), at: scroller.scrollTop, isAtEnd };
}

function guardInPage(this: Held, x: number, y: number) {
  const { kept, landed } = this;
  const home = landed === undefined ? null : (this.bare(landed).ownerDocument?.defaultView ?? null);
  if (kept === undefined || landed === undefined || home === null) return false;
  const until = performance.now() + 30_000;
  let verdict: Verdict = "none";
  const hosts = (node: PageNode): ReadonlyArray<PageNode> => {
    const { host } = (this.bare(node) as PageElement).getRootNode?.() ?? {};
    return host === undefined ? [node] : [node, ...hosts(host)];
  };
  const lands = ([first]: ReadonlyArray<PageNode>) => first !== undefined && (hosts(first).includes(landed) || hosts(landed).includes(first));
  const holds = (event: Pressing, isFirst: boolean) => {
    try {
      return (!isFirst || lands(event.composedPath())) && this.places(false).holds(kept, isFirst);
    } catch {
      return false;
    }
  };
  const hear = (isElsewhere: (event: Pressing) => boolean) => (event: Pressing) => {
    if (!event.isTrusted || verdict === "clicked" || performance.now() > until) return;
    const isFirst = verdict === "none";
    if (isFirst && isElsewhere(event)) return;
    if ((isFirst || verdict === "begun") && holds(event, isFirst)) {
      verdict = event.type === "click" ? "clicked" : "begun";
      return;
    }
    if (verdict !== "stopped") verdict = isFirst ? "stopped" : "cut";
    event.preventDefault();
    event.stopImmediatePropagation();
  };
  const types = ["pointerdown", "mousedown", "pointerup", "mouseup", "click"];
  const elsewhere = ({ clientX, clientY }: Pressing) => Math.abs(clientX - x) > 1 || Math.abs(clientY - y) > 1;
  const heard = [{ view: globalThis as Pick<PageWindow, "addEventListener" | "removeEventListener">, hears: hear(elsewhere) }, ...(home === globalThis ? [] : [{ view: home, hears: hear(() => false) }])];
  for (const { view, hears } of heard) for (const type of types) view.addEventListener(type, hears, { capture: true });
  this.guard = {
    verdict: () => verdict,
    leaves: () => {
      for (const { view, hears } of heard) for (const type of types) view.removeEventListener(type, hears, { capture: true });
    },
  };
  return true;
}

function judgeInPage(this: Held): Verdict {
  this.guard?.leaves();
  return this.guard?.verdict() ?? "none";
}

function arrivedInPage(this: Held): Verdict {
  return this.guard?.verdict() ?? "none";
}

function frontInPage() {
  return document.visibilityState === "visible" && document.hasFocus();
}

function paintedInPage() {
  return new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))));
}

export const find = (world: World, target: Wanted) => Effect.andThen("selector" in target ? Effect.void : world.named, world.ask(findInPage, Schema.Number, [{ value: target }]));

const missing: AuthorCause = { _tag: "TargetMissing", found: 0 };

const Around = Schema.NullOr(Schema.Record(Schema.String, Schema.String));

const placed = (world: World, isWhole: boolean) => Effect.flatMap(world.ask(placeInPage, Around, [{ value: isWhole }]), (around) => (around === null ? Effect.fail(missing) : Effect.succeed(around)));

export const sought = (world: World, target: Wanted) =>
  Effect.gen(function* () {
    const found = yield* find(world, target);
    if (found !== 1) return yield* Effect.fail<AuthorCause>({ _tag: "TargetMissing", found });
    if ("selector" in target) yield* world.named;
    return yield* placed(world, true);
  });

export const fieldOf = (world: World) => world.ask(fieldInPage, Schema.Struct({ role: Schema.String, isEditable: Schema.Boolean, isPassword: Schema.Boolean }), [{ value: passwordField }]);

const Size = { width: Schema.Number, height: Schema.Number };

const Area = Schema.Struct({ box: Schema.Struct({ left: Schema.Number, top: Schema.Number, ...Size }), view: Schema.Struct(Size), left: Schema.Number, top: Schema.Number });

type Area = typeof Area.Type;

export const areaOf = (world: World) => world.ask(areaInPage, Schema.Union([Schema.Literals(["hidden", "outside"]), Area]));

const visible = (world: World) =>
  Effect.flatMap(areaOf(world), (area) => (area === "hidden" ? Effect.fail(missing) : area === "outside" ? Effect.fail<AuthorCause>({ _tag: "TargetCovered" }) : Effect.succeed(area)));

const isIn = ({ left, top, width, height }: Box, { x, y }: Place) => x >= left && y >= top && x <= left + width && y <= top + height;

const Located = Schema.decodeUnknownEffect(Schema.Struct({ backendNodeId: Schema.Number }));

const hitAt = ({ bound, world }: Handoff, { x, y }: Place, { left, top }: Pick<Area, "left" | "top">, beside?: Place) =>
  Effect.gen(function* () {
    const { backendNodeId } = yield* Effect.flatMap(bound.call("DOM.getNodeForLocation", { x: x + left, y: y + top }), Located);
    const hit = yield* world.node(backendNodeId);
    return hit === undefined ? "foreign" : yield* world.ask(hitInPage, Schema.Literals(["target", "beside", "other", "foreign"]), [hit, ...(beside === undefined ? [] : [{ value: beside.x }, { value: beside.y }])]);
  });

const takes = (handoff: Handoff, end: Place, area: Area) =>
  Effect.gen(function* () {
    const middle = middleOf(area.box);
    if (end.x === middle.x && end.y === middle.y) return yield* hitAt(handoff, end, area);
    const held = yield* hitAt(handoff, middle, area);
    return held === "target" ? yield* hitAt(handoff, end, area, middle) : held;
  });

const pathInto = ({ pointer: { from }, pathFor, left }: Handoff, { box, view }: Area) =>
  Effect.flatMap(left, (time) => pathFor({ ...(from === undefined ? {} : { from }), target: box, view, within: Math.max(0, Math.min(longestPath, time)) }));

const wayTo = (handoff: Handoff, area: Area) =>
  Effect.gen(function* () {
    let held = "other";
    for (let attempt = 0; attempt <= endsTried; attempt += 1) {
      const path = yield* pathInto(handoff, attempt < endsTried ? area : { ...area, box: pixelAt(middleOf(area.box)) });
      const end = path.steps.at(-1);
      if (end === undefined) continue;
      const hit = yield* takes(handoff, end, area);
      if (hit === "target") return { ...path, end: { x: end.x, y: end.y } };
      held = hit;
    }
    return yield* Effect.fail<AuthorCause>({ _tag: held === "foreign" ? "OriginDenied" : "TargetCovered" });
  });

const aim = (handoff: Handoff) => Effect.flatMap(visible(handoff.world), (area) => wayTo(handoff, area));

const Described = Schema.decodeUnknownEffect(Schema.Struct({ node: Schema.Struct({ shadowRoots: Schema.optionalKey(Schema.Array(Schema.Struct({ backendNodeId: Schema.Number, shadowRootType: Schema.optionalKey(Schema.String) }))) }) }));

export const focusOf = ({ bound, world }: Pick<Handoff, "bound" | "world">) =>
  Effect.gen(function* () {
    let [root, held]: [ReadonlyArray<Given>, "own" | "password"] = [[], "own"];
    for (;;) {
      const place = yield* world.ask(focusInPage, Schema.Literals(["own", "password", "foreign", "nowhere"]), [{ value: passwordField }, ...root]);
      if (place === "foreign") return place;
      if (place === "nowhere") return held;
      held = place;
      const { node } = yield* Effect.flatMap(bound.call("DOM.describeNode", yield* world.held("active")), Described);
      const closed = node.shadowRoots?.find(({ shadowRootType }) => shadowRootType === "closed");
      const inner = closed === undefined ? undefined : yield* world.node(closed.backendNodeId);
      if (inner === undefined) return held;
      root = [inner];
    }
  });

const focused = (handoff: Pick<Handoff, "bound" | "world">) => Effect.flatMap(focusOf(handoff), (place) => (place === "foreign" ? Effect.fail<AuthorCause>({ _tag: "OriginDenied" }) : Effect.succeed(place)));

export const password: AuthorCause = { _tag: "PasswordField" };

export const isInFront = (world: World) => world.ask(frontInPage, Schema.Boolean);

const painted = (world: World) => world.ask(paintedInPage, Schema.Boolean, [], paintedWithin);

interface Key {
  readonly key: string;
  readonly code: string;
  readonly number: number;
  readonly text?: string;
}

const keyOf: { readonly [K in AuthorKey]: Key } = {
  Enter: { key: "Enter", code: "Enter", number: 13, text: "\r" },
  Tab: { key: "Tab", code: "Tab", number: 9 },
  Escape: { key: "Escape", code: "Escape", number: 27 },
  Backspace: { key: "Backspace", code: "Backspace", number: 8 },
  Delete: { key: "Delete", code: "Delete", number: 46 },
  Space: { key: " ", code: "Space", number: 32, text: " " },
  ArrowUp: { key: "ArrowUp", code: "ArrowUp", number: 38 },
  ArrowDown: { key: "ArrowDown", code: "ArrowDown", number: 40 },
  ArrowLeft: { key: "ArrowLeft", code: "ArrowLeft", number: 37 },
  ArrowRight: { key: "ArrowRight", code: "ArrowRight", number: 39 },
  Home: { key: "Home", code: "Home", number: 36 },
  End: { key: "End", code: "End", number: 35 },
  PageUp: { key: "PageUp", code: "PageUp", number: 33 },
  PageDown: { key: "PageDown", code: "PageDown", number: 34 },
};

export const focusing = (enabled: boolean) => ["Emulation.setFocusEmulationEnabled", { enabled }] as const;

export interface Pointer {
  from?: Place;
}

export interface Handoff {
  readonly bound: Bound;
  readonly world: World;
  readonly check: Effect.Effect<void, AuthorCause>;
  readonly halted: Effect.Effect<never, AuthorCause>;
  readonly pointer: Pointer;
  readonly pathFor: (press: Press) => Effect.Effect<Path, AuthorCause>;
  readonly left: Effect.Effect<number>;
  readonly preparing: <A, E>(work: Effect.Effect<A, E>) => Effect.Effect<A, E>;
  readonly acting: (method: string, params: object, within?: Duration.Duration) => Effect.Effect<unknown, BrowserFailure>;
  readonly withdrawn: Effect.Effect<void>;
}

export type Ended = (watching: Watch) => Effect.Effect<{ readonly outcome: AuthorOutcome; readonly look: Look; readonly loader?: string; readonly atEnd?: boolean }>;

const Navigation = Schema.decodeUnknownEffect(Schema.Struct({ loaderId: Schema.optionalKey(Schema.String), errorText: Schema.optionalKey(Schema.String), isDownload: Schema.optionalKey(Schema.Boolean) }));

const delivered: Ended = (watching) => Effect.map(watching.settled(looks.longest), (look) => ({ outcome: "delivered", look }));

export const navigate = ({ bound, check, acting }: Handoff, address: string) =>
  Effect.gen(function* () {
    yield* check;
    const { loaderId, errorText, isDownload } = yield* Effect.flatMap(acting("Page.navigate", { url: address, frameId: bound.frame }, navigationWithin), Navigation);
    const ended: Ended = (watching) =>
      Effect.map(watching.settled(looks.longest), (look) => {
        if (isDownload === true) return { outcome: "download", look };
        if (errorText !== undefined) return { outcome: "failed", look };
        if (loaderId === undefined) return { outcome: look.change === "newDocument" ? "superseded" : look.addresses.includes(new URL(address).href) ? "navigated" : "unconfirmed", look };
        return { outcome: look.loader === loaderId ? "navigated" : look.change === "newDocument" ? "superseded" : "unconfirmed", look, loader: loaderId };
      });
    return ended;
  });

const isInReach = (handoff: Handoff) => Effect.flatMap(visible(handoff.world), (area) => Effect.map(hitAt(handoff, middleOf(area.box), area), (hit) => hit === "target"));

const brought = (handoff: Handoff) =>
  Effect.gen(function* () {
    const { world, check, preparing } = handoff;
    if (!(yield* Effect.orElseSucceed(isInReach(handoff), () => false))) {
      yield* check;
      yield* preparing(world.ask(scrollInPage, Schema.Boolean));
    }
    yield* painted(world);
    return yield* aim(handoff);
  });

const travels = <E>({ pointer, halted }: Handoff, steps: ReadonlyArray<Step>, moves: (method: string, params: object) => Effect.Effect<unknown, E>) =>
  Effect.gen(function* () {
    const begun = yield* Clock.currentTimeMillis;
    for (const [index, { x, y, at }] of steps.entries()) {
      const now = yield* Clock.currentTimeMillis;
      const next = steps[index + 1];
      if (next !== undefined && begun + next.at + lateFrom < now) continue;
      yield* Effect.sleep(Math.max(0, begun + at - now));
      yield* moves("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
      pointer.from = { x, y };
    }
  }).pipe(Effect.raceFirst(halted));

const nears = (handoff: Handoff, steps: ReadonlyArray<Step>) => travels(handoff, steps, (method, params) => handoff.preparing(handoff.bound.call(method, params)));

const presses = ({ acting }: Handoff, { end, hold }: { readonly end: Place; readonly hold: number }, held: Effect.Effect<void>) =>
  Effect.gen(function* () {
    const pressed = { ...end, button: "left", clickCount: 1 };
    const releases = acting("Input.dispatchMouseEvent", { type: "mouseReleased", buttons: 0, ...pressed });
    yield* acting("Input.dispatchMouseEvent", { type: "mousePressed", buttons: 1, ...pressed });
    yield* Effect.onInterrupt(Effect.all([Effect.sleep(hold), held], { concurrency: 2, discard: true }), () => Effect.ignore(releases));
    yield* releases;
  });

const Verdicts = Schema.Literals(["none", "begun", "clicked", "stopped", "cut"]);

const guarded = (handoff: Handoff, way: { readonly end: Place; readonly hold: number }) =>
  Effect.gen(function* () {
    const { world, check, withdrawn } = handoff;
    const judged = Effect.orElseSucceed(world.ask(judgeInPage, Verdicts), () => "none" as const);
    let arrived: typeof Verdicts.Type = "none";
    const arrives = Effect.map(Effect.orElseSucceed(world.ask(arrivedInPage, Verdicts, [], arrivedWithin), () => "none" as const), (verdict) => void (arrived = verdict));
    if (!(yield* world.ask(guardInPage, Schema.Boolean, [{ value: way.end.x }, { value: way.end.y }]))) return yield* Effect.fail(missing);
    yield* Effect.onError(Effect.andThen(check, presses(handoff, way, arrives)), () => judged);
    const last = yield* judged;
    const verdict = last === "none" ? arrived : last;
    if (verdict === "stopped") yield* withdrawn;
    if (verdict === "stopped" || verdict === "cut") return yield* Effect.fail(missing);
    if (verdict === "none") return yield* Effect.fail<AuthorCause>({ _tag: "OutcomeUnknown" });
    return delivered;
  });

export const click = (handoff: Handoff, target: Wanted) =>
  Effect.gen(function* () {
    const { world, check } = handoff;
    let way = yield* brought(handoff);
    for (let look = 0; look < looksBeforePress; look += 1) {
      yield* check;
      yield* nears(handoff, way.steps);
      yield* Effect.all([painted(world), Effect.sleep(way.rest)], { concurrency: 2, discard: true });
      yield* sought(world, target);
      const area = yield* visible(world);
      if (isIn(area.box, way.end) && (yield* takes(handoff, way.end, area)) === "target") return yield* guarded(handoff, way);
      way = yield* wayTo(handoff, area);
    }
    return yield* Effect.fail<AuthorCause>({ _tag: "TargetCovered" });
  });

export const hover = (handoff: Handoff, target: Wanted) =>
  Effect.gen(function* () {
    const { steps } = yield* brought(handoff);
    yield* sought(handoff.world, target);
    yield* handoff.check;
    yield* travels(handoff, steps, handoff.acting);
    return delivered;
  });

const Scroller = Schema.Struct({ ...Area.fields, by: Schema.Number, at: Schema.Number, isAtEnd: Schema.Boolean });

export const scroll = (handoff: Handoff, direction: ScrollDirection, target?: Wanted) =>
  Effect.gen(function* () {
    const { world, check, preparing, acting, pointer } = handoff;
    const scroller = (turns: boolean) => world.ask(scrollerInPage, Scroller, [{ value: direction }, { value: turns }]);
    if (target !== undefined) yield* sought(world, target);
    yield* check;
    const before = yield* preparing(scroller(false));
    if (before.by === 0) return yield* Effect.fail(missing);
    yield* painted(world);
    const steps = pointer.from !== undefined && isIn(before.box, pointer.from) ? [] : (yield* pathInto(handoff, before)).steps;
    const end = steps.at(-1) ?? pointer.from;
    yield* check;
    if (end !== undefined && (yield* hitAt(handoff, end, before)) !== "foreign") {
      yield* nears(handoff, steps);
      yield* check;
      yield* acting("Input.dispatchMouseEvent", { type: "mouseWheel", x: end.x, y: end.y, deltaX: 0, deltaY: before.by });
      yield* Effect.sleep(turnedWithin);
    }
    if (!before.isAtEnd && (yield* scroller(false)).at === before.at) {
      yield* check;
      yield* preparing(scroller(true));
    }
    const ended: Ended = (watching) =>
      Effect.flatMap(watching.settled(looks.longest), (look) => Effect.map(Effect.orElseSucceed(scroller(false), () => undefined), (after) => ({ outcome: "delivered", look, atEnd: look.settled && after?.isAtEnd === true })));
    return ended;
  });

export const type = ({ bound, world, check, acting }: Handoff, target: Wanted, text: string) =>
  Effect.gen(function* () {
    yield* sought(world, target);
    const field = yield* world.held("found");
    yield* focused({ bound, world });
    yield* check;
    yield* acting("DOM.focus", field);
    if ((yield* focused({ bound, world })) === "password") return yield* Effect.fail(password);
    yield* placed(world, false);
    yield* check;
    yield* acting("Input.insertText", { text });
    return delivered;
  });

export const press = ({ bound, world, check, acting }: Handoff, pressed: AuthorKey) =>
  Effect.gen(function* () {
    const { key, code, number, text } = keyOf[pressed];
    const shared = { key, code, windowsVirtualKeyCode: number, nativeVirtualKeyCode: number };
    yield* painted(world);
    if ((yield* focused({ bound, world })) === "password" && pressed === "Space") return yield* Effect.fail(password);
    yield* check;
    yield* acting("Input.dispatchKeyEvent", { type: text === undefined ? "rawKeyDown" : "keyDown", ...shared, ...(text === undefined ? {} : { text, unmodifiedText: text }) });
    yield* acting("Input.dispatchKeyEvent", { type: "keyUp", ...shared });
    return delivered;
  });
