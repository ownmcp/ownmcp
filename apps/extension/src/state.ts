import type { Side } from "@ownmcp.dev/protocol/companion";
import { Schema } from "effect";
import { originOf, patternOf, released } from "./access.ts";
import type { Browser, Port } from "./browser.ts";

export const popupPage = "popup/popup.html";

const Link = Schema.Struct({
  connection: Schema.Literals(["unavailable", "ready"]),
  update: Schema.NullOr(Schema.Literals(["desktop", "extension"] satisfies ReadonlyArray<Side>)),
});

export type Link = typeof Link.Type;

export type ActiveTab = { readonly origin: string; readonly isReleased: boolean };

export type State = Link & { readonly tab: ActiveTab | undefined; readonly isWide: boolean; readonly isWithheld: boolean };

const start: Link = { connection: "unavailable", update: null };

export type LinkSource = { readonly show: (link: Partial<Link>) => void; readonly take: (port: Port) => boolean };

export const openLinkSource = (browser: Browser): LinkSource => {
  const popups = new Set<Port>();
  const page = browser.runtime.getURL(popupPage);
  let link = start;
  return {
    show: (changed) => {
      link = { ...link, ...changed };
      for (const popup of popups) popup.postMessage(link);
    },
    take: (port) => {
      if (port.sender?.id !== browser.runtime.id || port.sender.url !== page) return false;
      popups.add(port);
      port.onDisconnect.addListener(() => popups.delete(port));
      port.postMessage(link);
      return true;
    },
  };
};

const isLink = Schema.is(Link);

export type Surface = { readonly grant: () => Promise<void> };

export const openSurface = async (browser: Browser, show: (state: State) => void): Promise<Surface> => {
  let state: State = { ...start, tab: undefined, isWide: false, isWithheld: false };
  const change = (changed: Partial<State>) => {
    state = { ...state, ...changed };
    show(state);
  };
  const port = browser.runtime.connect({ name: "popup" });
  port.onMessage.addListener((message) => {
    if (isLink(message)) change(message);
  });
  port.onDisconnect.addListener(() => change(start));

  const [active] = await browser.tabs.query({ active: true, currentWindow: true });
  const target = (await browser.debugger.getTargets()).find(({ type, tabId }) => type === "page" && tabId !== undefined && tabId === active?.id);
  const origin = originOf(target?.url);
  const readAgain = async () => {
    const { origins, wide } = await released(browser);
    const isReleased = origin !== undefined && origins.has(origin);
    change({ tab: origin === undefined ? undefined : { origin, isReleased }, isWide: wide });
    return isReleased;
  };
  await readAgain();
  return {
    grant: async () => {
      if (origin === undefined) return;
      const isGranted = await browser.permissions.request({ origins: [patternOf(origin)] });
      change({ isWithheld: !(await readAgain()) && isGranted });
    },
  };
};
