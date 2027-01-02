import type { SessionRequest } from "@ownmcp.dev/core/executor";
import { Effect, PubSub } from "effect";
import type { BrowserFailure } from "../errors.ts";
import { inPage, type PageRequest } from "../page.ts";
import type { Event, Generation } from "../supervisor.ts";

export type PageDouble = {
  readonly origin: string;
  readonly events: PubSub.PubSub<Event>;
  readonly evaluated: (request: PageRequest) => Effect.Effect<unknown, BrowserFailure>;
  readonly loaderId?: () => string;
  readonly observed?: () => void;
};

export const isPageOf = (request: SessionRequest, { method, url, body }: PageRequest) => request.method === method && request.url === url && request.body === body;

export const pageDouble = ({ origin, events, evaluated, loaderId = () => "l", observed = () => undefined }: PageDouble): Generation => ({
  connection: {},
  pid: 1,
  directory: "double",
  crashDumps: "double",
  version: { product: "Chrome/0", revision: "0", protocolVersion: "1.3" },
  ended: Effect.never,
  stopped: Effect.never,
  events: PubSub.subscribe(events),
  call: (method, params) =>
    Effect.suspend((): Effect.Effect<unknown, BrowserFailure> => {
      switch (method) {
        case "Target.attachToTarget":
          return Effect.succeed({ sessionId: "s" });
        case "Target.getTargetInfo":
          return Effect.succeed({ targetInfo: { targetId: "t", type: "page" } });
        case "Page.getFrameTree":
          return Effect.succeed({ frameTree: { frame: { id: "f", loaderId: loaderId(), url: `${origin}/` } } });
        case "Page.createIsolatedWorld":
          return Effect.succeed({ executionContextId: 1 });
        case "Runtime.evaluate": {
          const expression = String(Reflect.get(params ?? {}, "expression"));
          if (!expression.includes(inPage.toString())) return Effect.succeed({ result: { value: true } });
          const [, request]: [string, PageRequest] = JSON.parse(`[${expression.slice(expression.lastIndexOf(")(") + 2, -1)}]`);
          return evaluated(request);
        }
        case "Network.getCookies":
          return Effect.succeed({ cookies: [] });
        case "Network.enable":
          return Effect.as(Effect.sync(observed), {});
        default:
          return Effect.succeed({});
      }
    }),
});
