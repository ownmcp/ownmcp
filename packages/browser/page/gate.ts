import { Effect, PubSub, Schema, type Scope } from "effect";
import { browserOf } from "../cdp.ts";
import type { BrowserFailure } from "../errors.ts";
import type { Generation } from "../supervisor.ts";
import { type Judge, judgedDocuments } from "./pause.ts";

const isTabCreated = Schema.is(Schema.Struct({ targetInfo: Schema.Struct({ targetId: Schema.String, type: Schema.Literal("page"), subtype: Schema.optionalKey(Schema.Never), openerId: Schema.optionalKey(Schema.String) }) }));
const isWindowAsked = Schema.is(Schema.Struct({ url: Schema.String }));

const loadsNothing = /^(?:about|blob|data):/u;

export interface GateRules {
  readonly isOwn: (target: string) => Effect.Effect<boolean>;
  readonly opens: (address: string) => boolean;
  readonly shows: (address: string) => boolean;
}

export interface Gate {
  readonly guards: (tab: { readonly target: string; readonly session: string }) => Effect.Effect<void>;
  readonly refused: Effect.Effect<ReadonlyArray<string>>;
}

export const gateOf = (generation: Generation, { isOwn, opens, shows }: GateRules): Effect.Effect<Gate, BrowserFailure, Scope.Scope> =>
  Effect.gen(function* () {
    const browser = browserOf(generation);
    const asked = new Set<string>();
    const strangers = new Set<string>();
    let tab: { readonly target: string; readonly session: string } | undefined;

    const isFrame = (frame: string) => Effect.match(browser("Target.getTargetInfo", { targetId: frame }), { onFailure: ({ _tag }) => _tag === "Refused", onSuccess: ({ targetInfo }) => targetInfo.type === "iframe" });

    const judge: Judge = ({ frame, url }) =>
      Effect.gen(function* () {
        if (frame === tab?.target) {
          if (!opens(url)) asked.add(url);
          return opens(url);
        }
        if (yield* isOwn(frame)) return true;
        if (yield* isFrame(frame)) return loadsNothing.test(url) || shows(url);
        if (strangers.has(frame)) asked.add(url);
        return false;
      });

    yield* browser("Target.setDiscoverTargets", { discover: true, filter: [{}] });
    const events = yield* generation.events;
    yield* Effect.forkScoped(
      Effect.forever(
        Effect.gen(function* () {
          const { method, params, sessionId } = yield* PubSub.take(events);
          if (method === "Page.windowOpen" && sessionId !== undefined && sessionId === tab?.session && isWindowAsked(params) && !loadsNothing.test(params.url)) asked.add(params.url);
          if (method !== "Target.targetCreated" || !isTabCreated(params) || tab === undefined || params.targetInfo.openerId !== tab.target) return;
          const { targetId } = params.targetInfo;
          strangers.add(targetId);
          yield* Effect.forkScoped(Effect.ignore(browser("Target.closeTarget", { targetId })));
        }),
      ),
    );
    yield* judgedDocuments(generation, judge);

    return {
      guards: (held) => Effect.sync(() => void (tab = held)),
      refused: Effect.sync(() => {
        const addresses = [...asked];
        asked.clear();
        return addresses;
      }),
    };
  });
