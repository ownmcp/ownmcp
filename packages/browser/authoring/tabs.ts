import { Option, Schema } from "effect";
import type { Event } from "../supervisor.ts";

export interface Tabs {
  readonly see: (event: Event) => ReadonlyArray<string>;
  readonly begin: () => void;
  readonly hear: (id: string) => void;
  readonly awaits: () => boolean;
  readonly unheard: (answered: ReadonlySet<string>) => number;
}

interface Tab {
  readonly opener: string | undefined;
  readonly first: string | undefined;
  url: string;
  state: "new" | "asked" | "heard" | "harmless";
}

const Listed = Schema.decodeUnknownOption(Schema.Struct({ targetInfo: Schema.Struct({ targetId: Schema.String, url: Schema.String, openerId: Schema.optionalKey(Schema.String) }) }));
const Gone = Schema.decodeUnknownOption(Schema.Struct({ targetId: Schema.String }));
const Requested = Schema.decodeUnknownOption(Schema.Struct({ url: Schema.String, disposition: Schema.Literals(["newTab", "newWindow"]) }));

const blank = "about:blank";

export const makeTabs = (page: string, watcher: string, hears: (event: Event) => boolean): Tabs => {
  const tabs = new Map<string, Tab>();
  const openers = new Set<string>();
  const unpaid = new Map<string, number>();
  const preceded = new Set<string>();
  let [hasBegun, windows, created] = [false, 0, 0];

  const isOpened = ({ opener, first, state }: Tab): boolean => {
    if (first !== undefined) return state !== "new" || (unpaid.get(first) ?? 0) > 0;
    if (opener === undefined || opener === page) return opener === page;
    const by = tabs.get(opener);
    return by !== undefined && isOpened(by);
  };

  const opened = (): ReadonlyArray<string> =>
    [...tabs].flatMap(([one, tab]) => {
      if (tab.state !== "new" || !isOpened(tab)) return [];
      if (tab.first === undefined) created += 1;
      else unpaid.set(tab.first, (unpaid.get(tab.first) ?? 0) - 1);
      tab.state = "asked";
      return [one];
    });

  const listed = (event: Event) => {
    const info = Option.getOrUndefined(Listed(event.params))?.targetInfo;
    if (info === undefined) return;
    const { targetId, url, openerId: opener } = info;
    const known = tabs.get(targetId);
    if (known === undefined) tabs.set(targetId, { opener, first: hasBegun && opener === undefined ? url : undefined, url, state: "new" });
    else known.url = url;
  };

  const gone = (event: Event) => {
    const tab = tabs.get(Option.getOrUndefined(Gone(event.params))?.targetId ?? "");
    if (tab?.state === "asked" && (!hasBegun || tab.url === blank)) tab.state = "harmless";
  };

  const missing = () => [...unpaid.values()].reduce((sum, count) => sum + count, 0);

  const isUnpaid = ({ state, first }: Tab) => state === "new" && first !== undefined && unpaid.has(first);

  const asks = (event: Event) => {
    if (event.sessionId === undefined || !hears(event)) return;
    if (event.method === "Page.windowOpen") {
      windows += 1;
      openers.add(event.sessionId);
      return;
    }
    const address = Option.getOrUndefined(Requested(event.params))?.url;
    if (address === undefined) return;
    if ([...tabs.values()].some(({ state, first }) => state === "new" && first === address)) preceded.add(address);
    unpaid.set(address, (unpaid.get(address) ?? 0) + 1);
    openers.add(event.sessionId);
  };

  return {
    see: (event) => {
      if (event.method === "Page.windowOpen" || event.method === "Page.frameRequestedNavigation") asks(event);
      else if (event.sessionId !== watcher) return [];
      else if (event.method === "Target.targetDestroyed") gone(event);
      else if (event.method === "Target.targetCreated" || event.method === "Target.targetInfoChanged") listed(event);
      else return [];
      return opened();
    },
    begin: () => {
      [hasBegun, windows, created] = [true, 0, 0];
    },
    hear: (id) => {
      const tab = tabs.get(id);
      if (tab !== undefined) tab.state = "heard";
    },
    awaits: () => missing() > 0 || preceded.size > 0,
    unheard: (answered) => {
      const missed = [...tabs.values()].filter((tab) => tab.state === "asked" || isUnpaid(tab)).length;
      return missed + ([...openers].every((opener) => answered.has(opener)) ? 0 : Math.max(0, windows - created) + missing());
    },
  };
};
