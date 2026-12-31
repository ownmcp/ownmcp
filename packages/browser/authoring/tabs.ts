import { Option, Schema } from "effect";
import type { Event } from "../supervisor.ts";

export interface Earlier {
  readonly targetId: string;
  readonly isTab: boolean;
}

export interface Tabs {
  readonly see: (event: Event) => void;
  readonly begin: () => ReadonlyArray<Earlier>;
  readonly knows: (target: string) => boolean;
  readonly unheard: () => number;
}

const Listed = Schema.decodeUnknownOption(Schema.Struct({ targetInfo: Schema.Struct({ targetId: Schema.String, type: Schema.String, openerId: Schema.optionalKey(Schema.String) }) }));
const Gone = Schema.decodeUnknownOption(Schema.Struct({ targetId: Schema.String }));
const Requested = Schema.decodeUnknownOption(Schema.Struct({ disposition: Schema.Literals(["newTab", "newWindow"]) }));

export const makeTabs = (page: string, watcher: string, hears: (event: Event) => boolean): Tabs => {
  const openers = new Map<string, string | undefined>();
  const shared = new Set<string>();
  let [hasBegun, asked, created, started] = [false, 0, 0, 0];

  const isOpened = (id: string): boolean => {
    const opener = openers.get(id);
    return opener !== undefined && (opener === page || isOpened(opener));
  };

  const listed = (event: Event) => {
    const info = Option.getOrUndefined(Listed(event.params))?.targetInfo;
    if (info === undefined || openers.has(info.targetId) || shared.has(info.targetId)) return;
    if (info.type === "shared_worker") {
      shared.add(info.targetId);
      if (hasBegun) started += 1;
      return;
    }
    openers.set(info.targetId, info.openerId);
    if (hasBegun && isOpened(info.targetId)) created += 1;
  };

  const gone = (event: Event) => {
    const id = Option.getOrUndefined(Gone(event.params))?.targetId ?? "";
    openers.delete(id);
    shared.delete(id);
  };

  return {
    see: (event) => {
      if (event.sessionId === watcher) {
        if (event.method === "Target.targetCreated") listed(event);
        if (event.method === "Target.targetDestroyed" && !hasBegun) gone(event);
        return;
      }
      if (hasBegun && hears(event) && (event.method === "Page.windowOpen" || (event.method === "Page.frameRequestedNavigation" && Option.isSome(Requested(event.params))))) asked += 1;
    },
    begin: () => {
      hasBegun = true;
      return [...[...openers.keys()].filter((id) => id !== page && isOpened(id)).map((targetId) => ({ targetId, isTab: true })), ...[...shared].map((targetId) => ({ targetId, isTab: false }))];
    },
    knows: (id) => openers.has(id) || shared.has(id),
    unheard: () => Math.max(asked, created) + started,
  };
};
