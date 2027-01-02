import type { AuthorCause, AuthorKey, AuthorOutcome, AuthorTarget } from "@ownmcp.dev/contracts/authoring";
import { Duration, Effect, Exit, Fiber, Option, Schema } from "effect";
import type { BrowserFailure } from "../errors.ts";
import type { Apart, Bare, Bound, Given, World } from "./binding.ts";
import { type Look, looks, type Watch } from "./listener.ts";

const navigationWithin = Duration.seconds(30);

const paintedWithin = Duration.seconds(5);

const contentWithin = 1_000;

const heardWithin = 10_000;

const heldFor = Duration.seconds(1);

interface PageWindow {
  readonly addEventListener: (type: string, hears: (event: { readonly isTrusted: boolean }) => void, options: object) => void;
  readonly performance: { readonly eventCounts: { readonly get: (type: string) => number | undefined } };
}

interface PageNode {
  readonly localName?: string;
  readonly parentNode: PageNode | null;
  readonly assignedSlot?: PageNode | null;
  readonly host?: PageNode;
  readonly element?: PageNode;
  readonly control?: PageNode | null;
  readonly matches?: (selector: string) => boolean;
  readonly defaultView?: (PageWindow & { readonly frameElement: PageNode | null }) | null;
  readonly ownerDocument?: PageNode | null;
  readonly contentWindow?: PageWindow | null;
  readonly contentDocument?: PageRoot | null;
  readonly childNodes?: Iterable<PageText | PageElement>;
}

interface PageText {
  readonly nodeType: number;
  readonly data: string;
  readonly assignedSlot: PageElement | null;
}

interface Box {
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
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
  readonly getRootNode: () => { readonly host?: PageElement };
  readonly scrollIntoView: (options: object) => void;
}

interface PageRoot {
  readonly activeElement: PageElement | null;
  readonly querySelectorAll: (selector: string) => Iterable<PageElement>;
  readonly childNodes: Iterable<PageText | PageElement>;
}

interface Held {
  readonly bare: Bare;
  readonly role: (element: PageElement) => string | null;
  readonly name: (element: PageElement) => string | null;
  readonly apart: Apart;
  found?: PageElement | undefined;
  text?: PageText | undefined;
  boxed?: PageElement | undefined;
  called?: string | undefined;
  active?: PageElement;
  views: ReadonlyArray<PageWindow>;
}

declare const document: PageRoot & { readonly visibilityState: string; readonly hasFocus: () => boolean; readonly createRange: () => Boxed & { readonly selectNodeContents: (text: PageText) => void } };
declare const getComputedStyle: (element: PageElement) => { readonly display: string; readonly visibility: string; readonly contentVisibility: string; readonly overflow: string };
declare const innerWidth: number;
declare const innerHeight: number;
declare const scrollX: number;
declare const scrollY: number;
declare const requestAnimationFrame: (work: () => void) => void;
declare const performance: { readonly now: () => number; readonly getEntriesByType: (type: "navigation") => ReadonlyArray<{ readonly domInteractive: number }> };
declare const PerformanceObserver: new (hears: (entries: { readonly getEntriesByName: (name: string) => ReadonlyArray<object> }) => void) => { readonly observe: (options: object) => void };

function findInPage(this: Held, target: AuthorTarget): number {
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

const passwordField = ":is(input[type=password i], [autocomplete~=current-password i], [autocomplete~=new-password i])";

function fieldInPage(this: Held, password: string) {
  const takesText = ":read-write:not([type=date], [type=time], [type=datetime-local], [type=month], [type=week], [aria-disabled=true], [aria-readonly=true])";
  const found = this.found === undefined ? undefined : this.bare(this.found);
  return { role: found?.getAttribute("role")?.slice(0, 64) ?? "textbox", isEditable: found?.matches(takesText) === true, isPassword: found?.matches(password) === true };
}

function pointInPage(this: Held) {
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
    if (x >= 0 && y >= 0 && x < innerWidth && y < innerHeight) return { x, y, left: Math.round(scrollX), top: Math.round(scrollY) };
    place = "outside";
  }
  return place;
}

function hitInPage(this: Held, node: PageNode) {
  const hit = this.bare(node).element ?? node;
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
  let isPassedOn = true;
  for (let node: PageNode | null = slotted?.assignedSlot ?? hit; node !== null; ) {
    const element: PageNode = this.bare(node);
    const { control, assignedSlot, parentNode, host, defaultView } = element;
    if (node === this.found || (isPassedOn && control != null && control === this.found)) return "target";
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

function frontInPage() {
  return document.visibilityState === "visible" && document.hasFocus();
}

function paintedInPage(longest: number) {
  const standsSince = performance.getEntriesByType("navigation")[0]?.domInteractive || performance.now();
  const showsContent = new Promise<void>((resolve) => {
    new PerformanceObserver((entries) => {
      if (entries.getEntriesByName("first-contentful-paint").length > 0) resolve();
    }).observe({ type: "paint", buffered: true });
    setTimeout(resolve, standsSince + longest - performance.now());
  });
  return showsContent.then(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true)))));
}

function hearsInPage(this: Held, type: string, longest: number, node: PageNode = this.active ?? (document as object as PageNode)) {
  const reached = this.bare(node).element ?? node;
  const { contentWindow, ownerDocument } = this.bare(reached);
  this.views = [contentWindow, (ownerDocument ?? reached).defaultView].filter((view) => view != null);
  return new Promise<boolean>((resolve) => {
    for (const view of this.views) view.addEventListener(type, ({ isTrusted }) => isTrusted && resolve(true), { capture: true, signal: AbortSignal.timeout(longest) });
    setTimeout(() => resolve(false), longest);
  });
}

function arrivalsInPage(this: Held, type: string) {
  return this.views.reduce((sum, { performance }) => sum + (performance.eventCounts.get(type) ?? 0), 0);
}

export const find = (world: World, target: AuthorTarget) => Effect.andThen(target.selector === undefined ? world.named : Effect.void, world.ask(findInPage, Schema.Number, [{ value: target }]));

export const fieldOf = (world: World) => world.ask(fieldInPage, Schema.Struct({ role: Schema.String, isEditable: Schema.Boolean, isPassword: Schema.Boolean }), [{ value: passwordField }]);

const Point = Schema.Struct({ x: Schema.Number, y: Schema.Number, left: Schema.Number, top: Schema.Number });

export const pointOf = (world: World) => world.ask(pointInPage, Schema.Union([Schema.Literals(["hidden", "outside"]), Point]));

const Located = Schema.decodeUnknownEffect(Schema.Struct({ backendNodeId: Schema.Number }));

const aim = ({ bound, world }: Pick<Handoff, "bound" | "world">) =>
  Effect.gen(function* () {
    const point = yield* pointOf(world);
    if (point === "hidden") return yield* Effect.fail<AuthorCause>({ _tag: "TargetMissing", found: 0 });
    if (point === "outside") return yield* Effect.fail<AuthorCause>({ _tag: "TargetCovered" });
    const { x, y, left, top } = point;
    const { backendNodeId } = yield* Effect.flatMap(bound.call("DOM.getNodeForLocation", { x: x + left, y: y + top }), Located);
    const hit = yield* world.node(backendNodeId);
    const held = hit === undefined ? "foreign" : yield* world.ask(hitInPage, Schema.Literals(["target", "other", "foreign"]), [hit]);
    if (hit === undefined || held !== "target") return yield* Effect.fail<AuthorCause>({ _tag: held === "foreign" ? "OriginDenied" : "TargetCovered" });
    return { at: { x, y }, hit };
  });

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

const painted = (world: World) => world.ask(paintedInPage, Schema.Boolean, [{ value: contentWithin }], paintedWithin);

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

export interface Handoff {
  readonly bound: Bound;
  readonly world: World;
  readonly check: Effect.Effect<void, AuthorCause>;
  readonly preparing: <A, E>(work: Effect.Effect<A, E>) => Effect.Effect<A, E>;
  readonly acting: (method: string, params: object, within?: Duration.Duration) => Effect.Effect<unknown, BrowserFailure>;
}

export type Ended = (watching: Watch) => Effect.Effect<{ readonly outcome: AuthorOutcome; readonly look: Look; readonly loader?: string }>;

const Navigation = Schema.decodeUnknownEffect(Schema.Struct({ loaderId: Schema.optionalKey(Schema.String), errorText: Schema.optionalKey(Schema.String), isDownload: Schema.optionalKey(Schema.Boolean) }));

const delivered: Ended = (watching) => Effect.map(watching.settled(looks.longest), (look) => ({ outcome: "delivered", look }));

interface Pressed {
  readonly type: "pointerdown" | "keydown";
  readonly at?: ReadonlyArray<Given>;
  readonly down: Effect.Effect<unknown, BrowserFailure>;
  readonly up: Effect.Effect<unknown, BrowserFailure>;
}

const arrives = ({ world, check }: Pick<Handoff, "world" | "check">, { type, at = [], down, up }: Pressed) =>
  Effect.scoped(
    Effect.gen(function* () {
      const heard = yield* Effect.forkScoped(world.ask(hearsInPage, Schema.Boolean, [{ value: type }, { value: heardWithin }, ...at], Duration.infinity), { startImmediately: true });
      const count = world.ask(arrivalsInPage, Schema.Number, [{ value: type }]);
      const before = yield* count;
      yield* check;
      yield* down;
      const wasHeard = Effect.map(Effect.timeoutOption(Effect.orElseSucceed(Fiber.join(heard), () => false), heldFor), Option.getOrElse(() => false));
      const arrival = yield* Effect.forkScoped(Effect.flatMap(Effect.exit(count), Exit.match({ onSuccess: (after) => Effect.succeed(after > before), onFailure: () => wasHeard })));
      yield* Effect.timeoutOption(Fiber.join(arrival), heldFor);
      yield* up;
      return (yield* Fiber.join(arrival)) ? delivered : yield* Effect.fail<AuthorCause>({ _tag: "OutcomeUnknown" });
    }),
  );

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

export const click = ({ bound, world, check, preparing, acting }: Handoff) =>
  Effect.gen(function* () {
    if (!(yield* Effect.isSuccess(aim({ bound, world })))) {
      yield* check;
      yield* preparing(world.ask(scrollInPage, Schema.Boolean));
    }
    yield* painted(world);
    const { at, hit } = yield* aim({ bound, world });
    const pressed = { ...at, button: "left", clickCount: 1 };
    return yield* arrives({ world, check }, {
      type: "pointerdown",
      at: [hit],
      down: acting("Input.dispatchMouseEvent", { type: "mousePressed", buttons: 1, ...pressed }),
      up: acting("Input.dispatchMouseEvent", { type: "mouseReleased", buttons: 0, ...pressed }),
    });
  });

export const type = ({ bound, world, check, acting }: Handoff, text: string) =>
  Effect.gen(function* () {
    const field = yield* world.held("found");
    yield* focused({ bound, world });
    yield* check;
    yield* acting("DOM.focus", field);
    if ((yield* focused({ bound, world })) === "password") return yield* Effect.fail(password);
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
    return yield* arrives({ world, check }, {
      type: "keydown",
      down: acting("Input.dispatchKeyEvent", { type: text === undefined ? "rawKeyDown" : "keyDown", ...shared, ...(text === undefined ? {} : { text, unmodifiedText: text }) }),
      up: acting("Input.dispatchKeyEvent", { type: "keyUp", ...shared }),
    });
  });
