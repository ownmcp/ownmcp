import type { AuthorCause } from "@ownmcp.dev/contracts/authoring";
import { type Duration, Effect, Option, Schema, type Scope } from "effect";
import type { BrowserFailure } from "../errors.ts";
import type { Generation } from "../supervisor.ts";
import { placesInPage } from "./place.ts";
import { outlinesInPage } from "./pseudo.ts";

export type Lost = Extract<AuthorCause, { readonly _tag: "OriginDenied" | "SessionChanged" | "SessionUnavailable" }>;

export interface Tab {
  readonly generation: Pick<Generation, "call" | "events" | "ended" | "directory">;
  readonly current: Effect.Effect<Option.Option<Pick<Generation, "directory">>>;
  readonly target: string;
  readonly origin: string;
}

export interface Place {
  readonly frame: string;
  readonly loader: string;
}

export interface Bound extends Place {
  readonly session: string;
  readonly call: (method: string, params?: object, within?: Duration.Duration) => Effect.Effect<unknown, BrowserFailure>;
  readonly place: Effect.Effect<Place, Lost>;
  readonly check: Effect.Effect<void, Lost>;
  readonly pageOf: (loader: string) => Effect.Effect<string>;
}

const Attached = Schema.decodeUnknownEffect(Schema.Struct({ sessionId: Schema.String }));

const Tree = Schema.decodeUnknownEffect(Schema.Struct({ frameTree: Schema.Struct({ frame: Schema.Struct({ id: Schema.String, loaderId: Schema.String, securityOrigin: Schema.String }) }) }));

const unavailable: Lost = { _tag: "SessionUnavailable" };

const changed: Lost = { _tag: "SessionChanged" };

export const originOf = (address: string): string | undefined => {
  const origin = URL.canParse(address) ? new URL(address).origin : "null";
  return origin === "null" ? undefined : origin;
};

const hexadecimal = (bytes: ArrayBuffer) => Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, "0")).join("");

const World = Schema.decodeUnknownEffect(Schema.Struct({ executionContextId: Schema.Number }));
const Held = Schema.decodeUnknownEffect(Schema.Struct({ result: Schema.Struct({ objectId: Schema.String }) }));
const Resolved = Schema.decodeUnknownEffect(Schema.Struct({ object: Schema.Struct({ objectId: Schema.optionalKey(Schema.String) }) }));

export interface Given {
  readonly objectId: string;
}

export interface World {
  readonly context: number;
  readonly ask: <A>(look: Function, answer: Schema.Decoder<A>, given?: ReadonlyArray<Given | { readonly value: unknown }>, within?: Duration.Duration) => Effect.Effect<A, BrowserFailure | Schema.SchemaError | Lost>;
  readonly named: Effect.Effect<void, BrowserFailure | Schema.SchemaError | Lost>;
  readonly held: (name: "found" | "active" | "hosts") => Effect.Effect<Given, BrowserFailure | Schema.SchemaError | Lost>;
  readonly node: (backendNodeId: number) => Effect.Effect<Given | undefined, BrowserFailure | Schema.SchemaError | Lost>;
}

export type Bare = <N extends object>(node: N) => N;

function bareInPage<N extends object>(node: N): N {
  if (Object.prototype.toString.call(node) !== "[object HTMLFormElement]") return node;
  return new Proxy(node, {
    get: (_, name) => {
      const value: unknown = Reflect.get(Object.getPrototypeOf(node), name, node);
      return typeof value === "function" ? value.bind(node) : value;
    },
  });
}

interface PageElement {
  readonly assignedSlot: PageElement | null;
  readonly parentElement: PageElement | null;
  readonly shadowRoot: { readonly activeElement: PageElement | null } | null;
  readonly getRootNode: () => { readonly host?: PageElement };
  readonly matches: (selector: string) => boolean;
}

declare const document: { readonly activeElement: PageElement | null; readonly querySelector: (selector: string) => object | null };

export type Apart = () => (element: object) => boolean;

function apartInPage(this: { readonly bare: Bare }): ReturnType<Apart> {
  const above = (element: PageElement) => {
    const own = this.bare(element);
    return own.assignedSlot ?? own.parentElement ?? own.getRootNode().host;
  };
  const withFocus = new Set<PageElement>();
  const activeIn = (active: PageElement | null | undefined): PageElement | undefined => (active == null ? undefined : (activeIn(this.bare(active).shadowRoot?.activeElement) ?? active));
  for (let element = activeIn(document.activeElement); element !== undefined; element = above(element)) withFocus.add(element);
  const isBehind = document.querySelector("dialog:modal") !== null;
  const known = new Map<PageElement, readonly [isMuted: boolean, isInert: boolean]>();
  const stateOf = (element: PageElement): readonly [isMuted: boolean, isInert: boolean] => {
    const before = known.get(element);
    if (before !== undefined) return before;
    const own = this.bare(element);
    const outer = above(element);
    const [isMuted, isInert] = outer === undefined ? [false, isBehind] : stateOf(outer);
    const state = [isMuted || (own.matches("[aria-hidden=true i]") && !withFocus.has(element)), own.matches("[inert]") || (isInert && !own.matches("dialog:modal"))] as const;
    known.set(element, state);
    return state;
  };
  return (element) => stateOf(element as PageElement).includes(true);
}

function heldInPage(this: { readonly [name: string]: unknown }, name: string) {
  return this[name];
}

export const worldOf = ({ call: calls, frame, check }: Bound, known?: number): Effect.Effect<World, BrowserFailure | Schema.SchemaError | Lost> =>
  Effect.gen(function* () {
    const call = (method: string, params: object, within?: Duration.Duration) => Effect.catch(calls(method, params, within), (failure) => Effect.andThen(check, Effect.fail(failure)));
    const executionContextId = known ?? (yield* Effect.flatMap(call("Page.createIsolatedWorld", { frameId: frame }), World)).executionContextId;
    const evaluated = (expression: string) => Effect.map(Effect.flatMap(call("Runtime.evaluate", { expression, contextId: executionContextId, includeCommandLineAPI: true }), Held), ({ result }) => result.objectId);
    const objectId = yield* evaluated(`({ role: getAccessibleRole, name: getAccessibleName, bare: ${bareInPage.toString()}, apart: ${apartInPage.toString()}, outlines: ${outlinesInPage.toString()}, places: ${placesInPage.toString()} })`);
    const run = (look: Function, given: ReadonlyArray<object>, returnByValue: boolean, within?: Duration.Duration) =>
      call("Runtime.callFunctionOn", { objectId, functionDeclaration: look.toString(), arguments: given, returnByValue, awaitPromise: true }, within);
    return {
      context: executionContextId,
      ask: (look, answer, given = [], within) =>
        Effect.map(Effect.flatMap(run(look, given, true, within), Schema.decodeUnknownEffect(Schema.Struct({ result: Schema.Struct({ value: answer }), exceptionDetails: Schema.optionalKey(Schema.Never) }))), ({ result }) => result.value),
      named: Effect.flatMap(evaluated("document.head ?? document.documentElement ?? document"), (single) => Effect.asVoid(call("Accessibility.getPartialAXTree", { objectId: single, fetchRelatives: false }))),
      held: (name) => Effect.map(Effect.flatMap(run(heldInPage, [{ value: name }], false), Held), ({ result }) => ({ objectId: result.objectId })),
      node: (backendNodeId) =>
        Effect.map(Effect.flatMap(call("DOM.resolveNode", { backendNodeId, executionContextId }), Resolved), ({ object }) => (object.objectId === undefined ? undefined : { objectId: object.objectId })),
    };
  });

export const bind = ({ generation, current, target, origin }: Tab): Effect.Effect<Bound, Lost, Scope.Scope> =>
  Effect.gen(function* () {
    const connected = Effect.flatMap(
      current,
      (held): Effect.Effect<void, Lost> => (Option.isNone(held) ? Effect.fail(unavailable) : held.value.directory === generation.directory ? Effect.void : Effect.fail(changed)),
    );
    yield* connected;
    const { sessionId: session } = yield* Effect.acquireRelease(
      Effect.mapError(Effect.flatMap(generation.call("Target.attachToTarget", { targetId: target, flatten: true }), Attached), () => unavailable),
      ({ sessionId }) => Effect.ignore(generation.call("Target.detachFromTarget", { sessionId })),
    );
    const call: Bound["call"] = (method, params = {}, within) => generation.call(method, params, session, within);
    const place = Effect.gen(function* () {
      yield* connected;
      const { frame } = (yield* Effect.mapError(Effect.flatMap(call("Page.getFrameTree"), Tree), () => unavailable)).frameTree;
      const effective = originOf(frame.securityOrigin);
      if (effective === undefined) return yield* Effect.fail(unavailable);
      if (effective !== origin) return yield* Effect.fail<Lost>({ _tag: "OriginDenied" });
      return { frame: frame.id, loader: frame.loaderId };
    });
    const { frame, loader } = yield* place;
    return {
      session,
      frame,
      loader,
      call,
      place,
      check: Effect.flatMap(place, (now) => (now.frame === frame && now.loader === loader ? Effect.void : Effect.fail(changed))),
      pageOf: (of) => Effect.map(Effect.promise(() => crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify([generation.directory, target, frame, of])))), (digest) => hexadecimal(digest).slice(0, 32)),
    };
  });
