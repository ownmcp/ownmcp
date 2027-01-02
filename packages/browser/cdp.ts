import { type Duration, Effect, Schema } from "effect";
import { type BrowserFailure, Refused } from "./errors.ts";
import type { Generation } from "./supervisor.ts";

const Frame = Schema.Struct({ id: Schema.String, loaderId: Schema.String, url: Schema.String });

const TargetInfo = Schema.Struct({ targetId: Schema.String, type: Schema.String, subtype: Schema.optionalKey(Schema.String) });

const commands = {
  "Target.attachToTarget": Schema.Struct({ sessionId: Schema.String }),
  "Page.getFrameTree": Schema.Struct({ frameTree: Schema.Struct({ frame: Frame }) }),
  "Page.addScriptToEvaluateOnNewDocument": Schema.Struct({ identifier: Schema.String }),
  "Page.removeScriptToEvaluateOnNewDocument": Schema.Struct({}),
  "Page.createIsolatedWorld": Schema.Struct({ executionContextId: Schema.Number }),
  "Network.enable": Schema.Struct({}),
  "Runtime.evaluate": Schema.Struct({
    result: Schema.Struct({ value: Schema.optionalKey(Schema.Unknown) }),
    exceptionDetails: Schema.optionalKey(Schema.Struct({ text: Schema.String })),
  }),
  "Network.getCookies": Schema.Struct({ cookies: Schema.Array(Schema.Struct({ name: Schema.String, httpOnly: Schema.Boolean })) }),
  "Target.getTargetInfo": Schema.Struct({ targetInfo: TargetInfo }),
  "Target.createTarget": Schema.Struct({ targetId: Schema.String }),
  "Target.getTargets": Schema.Struct({ targetInfos: Schema.Array(TargetInfo) }),
  "Target.activateTarget": Schema.Struct({}),
  "Browser.setDownloadBehavior": Schema.Struct({}),
  "Fetch.enable": Schema.Struct({}),
  "Fetch.continueResponse": Schema.Struct({}),
  "Fetch.fulfillRequest": Schema.Struct({}),
  "Fetch.failRequest": Schema.Struct({}),
  "Target.setDiscoverTargets": Schema.Struct({}),
  "Target.closeTarget": Schema.Struct({}),
  "Fetch.disable": Schema.Struct({}),
  "Fetch.continueRequest": Schema.Struct({}),
  "Page.enable": Schema.Struct({}),
  "Page.navigate": Schema.Struct({ frameId: Schema.String, loaderId: Schema.optionalKey(Schema.String), errorText: Schema.optionalKey(Schema.String) }),
  "Page.handleJavaScriptDialog": Schema.Struct({}),
  "Network.setBypassServiceWorker": Schema.Struct({}),
  "Network.getResponseBody": Schema.Struct({ body: Schema.String, base64Encoded: Schema.Boolean }),
  "Input.dispatchMouseEvent": Schema.Struct({}),
  "Input.dispatchKeyEvent": Schema.Struct({}),
  "Input.insertText": Schema.Struct({}),
} as const;

type Params = {
  readonly "Target.attachToTarget": { readonly targetId: string; readonly flatten: true };
  readonly "Page.getFrameTree": Record<string, never>;
  readonly "Page.addScriptToEvaluateOnNewDocument": { readonly source: string; readonly worldName: string };
  readonly "Page.removeScriptToEvaluateOnNewDocument": { readonly identifier: string };
  readonly "Page.createIsolatedWorld": { readonly frameId: string; readonly worldName: string };
  readonly "Network.enable": Record<string, never>;
  readonly "Runtime.evaluate": { readonly expression: string; readonly contextId: number; readonly awaitPromise: true; readonly returnByValue: true };
  readonly "Network.getCookies": { readonly urls: ReadonlyArray<string> };
  readonly "Target.getTargetInfo": { readonly targetId: string };
  readonly "Target.createTarget": { readonly url: string; readonly newWindow: true };
  readonly "Target.getTargets": { readonly filter?: ReadonlyArray<Record<string, never>> };
  readonly "Target.activateTarget": { readonly targetId: string };
  readonly "Browser.setDownloadBehavior": { readonly behavior: "deny" };
  readonly "Fetch.enable": { readonly patterns: ReadonlyArray<{ readonly urlPattern: string; readonly requestStage: "Response" } | { readonly urlPattern: string; readonly resourceType: "Document"; readonly requestStage: "Request" }> };
  readonly "Fetch.continueResponse": { readonly requestId: string };
  readonly "Fetch.fulfillRequest": { readonly requestId: string; readonly responseCode: number; readonly responseHeaders?: ReadonlyArray<{ readonly name: string; readonly value: string }>; readonly body?: string };
  readonly "Fetch.failRequest": { readonly requestId: string; readonly errorReason: "Aborted" | "BlockedByClient" };
  readonly "Target.setDiscoverTargets": { readonly discover: true; readonly filter: ReadonlyArray<Record<string, never>> };
  readonly "Target.closeTarget": { readonly targetId: string };
  readonly "Fetch.disable": Record<string, never>;
  readonly "Fetch.continueRequest": { readonly requestId: string };
  readonly "Page.enable": Record<string, never>;
  readonly "Page.navigate": { readonly url: string; readonly transitionType: "auto_toplevel" };
  readonly "Page.handleJavaScriptDialog": { readonly accept: boolean };
  readonly "Network.setBypassServiceWorker": { readonly bypass: true };
  readonly "Network.getResponseBody": { readonly requestId: string };
  readonly "Input.dispatchMouseEvent": { readonly type: "mouseMoved" | "mousePressed" | "mouseReleased" | "mouseWheel"; readonly x: number; readonly y: number; readonly button?: "left"; readonly clickCount?: 1; readonly deltaX?: number; readonly deltaY?: number };
  readonly "Input.dispatchKeyEvent": { readonly type: "rawKeyDown" | "keyUp"; readonly key: string; readonly code: string; readonly windowsVirtualKeyCode: number; readonly commands?: ReadonlyArray<string> };
  readonly "Input.insertText": { readonly text: string };
};

export type Method = keyof typeof commands;

export type Result<M extends Method> = (typeof commands)[M]["Type"];

export type Frame = typeof Frame.Type;

export type Browser = <M extends Method>(method: M, params: Params[M], within?: Duration.Duration) => Effect.Effect<Result<M>, BrowserFailure>;

export type Session = {
  readonly id: string;
  readonly generation: Generation;
  readonly send: <M extends Method>(method: M, params: Params[M], within?: Duration.Duration) => Effect.Effect<Result<M>, BrowserFailure>;
};

const sendOn =
  (generation: Generation, sessionId: string | undefined) =>
  <M extends Method>(method: M, params: Params[M], within?: Duration.Duration): Effect.Effect<Result<M>, BrowserFailure> =>
    Effect.flatMap(generation.call(method, params, sessionId, within), (reply) =>
      Effect.mapError(Schema.decodeUnknownEffect(commands[method])(reply), (failure) => new Refused({ method, detail: failure.message })),
    );

export const browserOf = (generation: Generation): Browser => sendOn(generation, undefined);

export const attach = (generation: Generation, targetId: string): Effect.Effect<Session, BrowserFailure> =>
  Effect.map(sendOn(generation, undefined)("Target.attachToTarget", { targetId, flatten: true }), ({ sessionId }) => ({
    id: sessionId,
    generation,
    send: sendOn(generation, sessionId),
  }));
