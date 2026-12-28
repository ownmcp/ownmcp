import type { AuthorCause, AuthorKey, AuthorOutcome, AuthorTarget, PageChange } from "@ownmcp/contracts/authoring";
import { asksToWait, cooldownUntil } from "@ownmcp/core/dispatcher";
import type { Cooldown } from "@ownmcp/core/executor";
import { Clock, Duration, Effect, Option, PubSub, Schema } from "effect";
import type { BrowserFailure } from "../errors.ts";
import type { Event, Generation } from "../supervisor.ts";
import { type Bound, originOf } from "./binding.ts";

const navigationWithin = Duration.seconds(30);

const paintedWithin = Duration.seconds(5);

export const looks = { quiet: 500, longest: 5000, every: Duration.millis(50) } as const;

export interface Look {
  readonly change: PageChange;
  readonly loader: string;
  readonly settled: boolean;
  readonly addresses: ReadonlyArray<string>;
  readonly cooldown?: Cooldown;
}

const Framed = Schema.decodeUnknownOption(Schema.Struct({ frame: Schema.Struct({ id: Schema.String, loaderId: Schema.String }) }));
const Within = Schema.decodeUnknownOption(Schema.Struct({ frameId: Schema.String, url: Schema.String }));
const Loading = Schema.decodeUnknownOption(Schema.Struct({ frameId: Schema.String }));
const Asked = Schema.decodeUnknownOption(Schema.Struct({ requestId: Schema.String }));
const Answered = Schema.decodeUnknownOption(Schema.Struct({ response: Schema.Struct({ url: Schema.String, status: Schema.Number, headers: Schema.Record(Schema.String, Schema.String) }) }));
const Detached = Schema.decodeUnknownOption(Schema.Struct({ sessionId: Schema.String }));

export const watch = (generation: Pick<Generation, "events">, bound: Bound, origin: string) =>
  Effect.gen(function* () {
    const events = yield* generation.events;
    yield* bound.call("Page.enable");
    yield* bound.call("Network.enable", { maxTotalBufferSize: 0, maxResourceBufferSize: 0 });
    yield* PubSub.takeUpTo(events, Number.POSITIVE_INFINITY);

    const asked = new Set<string>();
    const addresses: Array<string> = [];
    let [change, loader, isLoading]: [PageChange, string, boolean] = ["none", bound.loader, false];
    let cooldown: Cooldown | undefined;

    const isTop = (frame: string | undefined) => frame === bound.frame;

    const see = ({ method, params, sessionId }: Event) =>
      Effect.gen(function* () {
        if (method === "Target.detachedFromTarget" && Option.getOrUndefined(Detached(params))?.sessionId === bound.session) change = "closed";
        if (sessionId !== bound.session || change === "closed") return;
        switch (method) {
          case "Inspector.targetCrashed":
          case "Inspector.detached":
            change = "closed";
            return;
          case "Page.frameNavigated": {
            const frame = Option.getOrUndefined(Framed(params))?.frame;
            if (!isTop(frame?.id) || frame === undefined || frame.loaderId === loader) return;
            [change, loader] = ["newDocument", frame.loaderId];
            asked.clear();
            return;
          }
          case "Page.navigatedWithinDocument": {
            const moved = Option.getOrUndefined(Within(params));
            if (moved === undefined || !isTop(moved.frameId)) return;
            addresses.push(moved.url);
            if (change === "none") change = "sameDocument";
            return;
          }
          case "Page.frameStartedLoading":
          case "Page.frameStoppedLoading":
            if (isTop(Option.getOrUndefined(Loading(params))?.frameId)) isLoading = method === "Page.frameStartedLoading";
            return;
          case "Network.requestWillBeSent":
            Option.map(Asked(params), ({ requestId }) => asked.add(requestId));
            return;
          case "Network.loadingFinished":
          case "Network.loadingFailed":
            Option.map(Asked(params), ({ requestId }) => asked.delete(requestId));
            return;
          case "Network.responseReceived": {
            const response = Option.getOrUndefined(Answered(params))?.response;
            if (response === undefined || originOf(response.url) !== origin) return;
            const reply = { status: response.status, headers: Object.fromEntries(Object.entries(response.headers).map(([name, value]) => [name.toLowerCase(), value])), body: "" };
            if (!asksToWait(reply)) return;
            const told = yield* cooldownUntil(reply);
            if (cooldown === undefined || told.until > cooldown.until) cooldown = told;
            return;
          }
          default:
            return;
        }
      });

    const caughtUp = Effect.gen(function* () {
      const seen = yield* PubSub.takeUpTo(events, Number.POSITIVE_INFINITY);
      yield* Effect.forEach(seen, see, { discard: true });
      return seen.some(({ sessionId }) => sessionId === bound.session);
    });

    const now = (settled: boolean): Look => ({ change, loader, settled, addresses: [...addresses], ...(cooldown === undefined ? {} : { cooldown }) });

    return {
      now: Effect.map(caughtUp, () => now(asked.size === 0 && !isLoading)),
      settled: (longest: number) =>
        Effect.gen(function* () {
          const begun = yield* Clock.currentTimeMillis;
          let quietSince = begun;
          for (;;) {
            const isBusy = yield* caughtUp;
            const at = yield* Clock.currentTimeMillis;
            if (change === "closed") return now(true);
            if (isBusy || asked.size > 0 || isLoading) quietSince = at;
            if (at - quietSince >= looks.quiet) return now(true);
            if (at - begun >= longest) return now(false);
            yield* Effect.sleep(looks.every);
          }
        }),
    };
  });

export type Watch = Effect.Success<ReturnType<typeof watch>>;

const Document = Schema.decodeUnknownEffect(Schema.Struct({ root: Schema.Struct({ nodeId: Schema.Number }) }));
const Chosen = Schema.decodeUnknownEffect(Schema.Struct({ nodeIds: Schema.Array(Schema.Number) }));
const Described = Schema.decodeUnknownEffect(Schema.Struct({ node: Schema.Struct({ backendNodeId: Schema.Number }) }));
const Valued = Schema.Struct({ value: Schema.optionalKey(Schema.Unknown) });
const Accessible = Schema.decodeUnknownEffect(
  Schema.Struct({ nodes: Schema.Array(Schema.Struct({ ignored: Schema.Boolean, role: Schema.optionalKey(Valued), backendDOMNodeId: Schema.optionalKey(Schema.Number), properties: Schema.optionalKey(Schema.Array(Schema.Struct({ name: Schema.String, value: Valued }))) })) }),
);

export interface Found {
  readonly count: number;
  readonly element: number | undefined;
}

export const find = ({ call }: Pick<Bound, "call">, target: AuthorTarget) =>
  Effect.gen(function* () {
    const { nodeId } = (yield* Effect.flatMap(call("DOM.getDocument", { depth: 0 }), Document)).root;
    if (target.selector === undefined) {
      const { nodes } = yield* Effect.flatMap(call("Accessibility.queryAXTree", { nodeId, role: target.role, accessibleName: target.name }), Accessible);
      const elements = nodes.flatMap(({ ignored, backendDOMNodeId }) => (ignored || backendDOMNodeId === undefined ? [] : [backendDOMNodeId]));
      return { count: elements.length, element: elements[0] } satisfies Found as Found;
    }
    const { nodeIds } = yield* Effect.catchTag(Effect.flatMap(call("DOM.querySelectorAll", { nodeId, selector: target.selector }), Chosen), "Refused", () => Effect.succeed({ nodeIds: [] }));
    const [first] = nodeIds;
    if (first === undefined) return { count: 0, element: undefined };
    const { node } = yield* Effect.flatMap(call("DOM.describeNode", { nodeId: first }), Described);
    return { count: nodeIds.length, element: node.backendNodeId } satisfies Found as Found;
  });

export const fieldOf = ({ call }: Pick<Bound, "call">, element: number) =>
  Effect.gen(function* () {
    const { nodes } = yield* Effect.flatMap(call("Accessibility.getPartialAXTree", { backendNodeId: element, fetchRelatives: false }), Accessible);
    const { role, properties = [] } = nodes[0] ?? {};
    const holds = (property: string) => properties.find(({ name }) => name === property)?.value.value;
    return { role: typeof role?.value === "string" ? role.value : "none", isEditable: holds("editable") !== undefined && holds("disabled") !== true && holds("readonly") !== true };
  });

const Quads = Schema.decodeUnknownEffect(Schema.Struct({ quads: Schema.Array(Schema.Array(Schema.Number)) }));
const Metrics = Schema.decodeUnknownEffect(Schema.Struct({ cssLayoutViewport: Schema.Struct({ clientWidth: Schema.Number, clientHeight: Schema.Number }) }));

interface Point {
  readonly x: number;
  readonly y: number;
}

const middleOf = ([x1 = 0, y1 = 0, x2 = 0, y2 = 0, x3 = 0, y3 = 0, x4 = 0, y4 = 0]: ReadonlyArray<number>): Point | undefined => {
  const area = Math.abs(x1 * y2 - x2 * y1 + (x2 * y3 - x3 * y2) + (x3 * y4 - x4 * y3) + (x4 * y1 - x1 * y4)) / 2;
  return area < 1 ? undefined : { x: (x1 + x2 + x3 + x4) / 4, y: (y1 + y2 + y3 + y4) / 4 };
};

export type Pointed = { readonly _tag: "Shown"; readonly point: Point } | { readonly _tag: "Outside" | "Hidden" };

export const pointOf = ({ call }: Pick<Bound, "call">, element: number) =>
  Effect.gen(function* () {
    const { quads } = yield* Effect.catchTag(Effect.flatMap(call("DOM.getContentQuads", { backendNodeId: element }), Quads), "Refused", () => Effect.succeed({ quads: [] }));
    const points = quads.map(middleOf).filter((point) => point !== undefined);
    if (points.length === 0) return { _tag: "Hidden" } satisfies Pointed as Pointed;
    const { clientWidth, clientHeight } = (yield* Effect.flatMap(call("Page.getLayoutMetrics"), Metrics)).cssLayoutViewport;
    const point = points.find(({ x, y }) => x >= 0 && y >= 0 && x < clientWidth && y < clientHeight);
    return (point === undefined ? { _tag: "Outside" } : { _tag: "Shown", point }) satisfies Pointed as Pointed;
  });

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

const World = Schema.decodeUnknownEffect(Schema.Struct({ executionContextId: Schema.Number }));
const Evaluated = Schema.decodeUnknownEffect(Schema.Struct({ result: Schema.Struct({ value: Schema.Boolean }) }));

export const stageOf = ({ call, frame }: Bound) =>
  Effect.gen(function* () {
    const { executionContextId: contextId } = yield* Effect.flatMap(call("Page.createIsolatedWorld", { frameId: frame }), World);
    const holds = (expression: string) => Effect.map(Effect.flatMap(call("Runtime.evaluate", { expression, contextId, awaitPromise: true, returnByValue: true }, paintedWithin), Evaluated), ({ result }) => result.value);
    return {
      isVisible: yield* holds(`document.visibilityState === "visible"`),
      painted: holds("new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))"),
    };
  });

export type Stage = Effect.Success<ReturnType<typeof stageOf>>;

export const focusing = (enabled: boolean) => ["Emulation.setFocusEmulationEnabled", { enabled }] as const;

export interface Handoff {
  readonly bound: Bound;
  readonly stage: Stage;
  readonly check: Effect.Effect<void, AuthorCause>;
  readonly acting: (method: string, params: object, within?: Duration.Duration) => Effect.Effect<unknown, BrowserFailure>;
}

export type Ended = (watching: Watch) => Effect.Effect<{ readonly outcome: AuthorOutcome; readonly look: Look; readonly loader?: string }>;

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
        if (loaderId === undefined) return { outcome: look.change === "newDocument" ? "superseded" : look.addresses.includes(address) ? "navigated" : "unconfirmed", look };
        return { outcome: look.loader === loaderId ? "navigated" : look.change === "newDocument" ? "superseded" : "unconfirmed", look, loader: loaderId };
      });
    return ended;
  });

export const click = ({ bound, stage, check, acting }: Handoff, element: number) =>
  Effect.gen(function* () {
    if ((yield* pointOf(bound, element))._tag === "Outside") {
      yield* check;
      yield* acting("DOM.scrollIntoViewIfNeeded", { backendNodeId: element });
    }
    yield* stage.painted;
    const pointed = yield* pointOf(bound, element);
    if (pointed._tag !== "Shown") return yield* Effect.fail<AuthorCause>({ _tag: "TargetMissing", found: 0 });
    const pressed = { ...pointed.point, button: "left", clickCount: 1 };
    yield* check;
    yield* acting("Input.dispatchMouseEvent", { type: "mousePressed", buttons: 1, ...pressed });
    yield* acting("Input.dispatchMouseEvent", { type: "mouseReleased", buttons: 0, ...pressed });
    return delivered;
  });

export const type = ({ check, acting }: Handoff, element: number, text: string) =>
  Effect.gen(function* () {
    yield* check;
    yield* acting("DOM.focus", { backendNodeId: element });
    yield* check;
    yield* acting("Input.insertText", { text });
    return delivered;
  });

export const press = ({ check, acting }: Handoff, pressed: AuthorKey) =>
  Effect.gen(function* () {
    const { key, code, number, text } = keyOf[pressed];
    const shared = { key, code, windowsVirtualKeyCode: number, nativeVirtualKeyCode: number };
    yield* check;
    yield* acting("Input.dispatchKeyEvent", { type: text === undefined ? "rawKeyDown" : "keyDown", ...shared, ...(text === undefined ? {} : { text, unmodifiedText: text }) });
    yield* acting("Input.dispatchKeyEvent", { type: "keyUp", ...shared });
    return delivered;
  });
